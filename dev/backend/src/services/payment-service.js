const crypto = require("node:crypto");
const { nextId, saveState } = require("../data/store");
const { createException } = require("../domain/exception-rules");
const { logOrderStatus, createPickupCode } = require("../domain/rules");
const ledgerRepository = require("../repositories/ledger-repository");
const inventoryRepository = require("../repositories/inventory-repository");
const orderRepository = require("../repositories/order-repository");
const productRepository = require("../repositories/product-repository");
const userRepository = require("../repositories/user-repository");
const { publicUser } = require("../http/http-utils");
const { createLfwinClient } = require("./lfwin-payment-client");
const { exclusive, isBusy } = require("./operation-lock");
const { releaseOrderPoints } = require("../domain/point-reservations");
const { isolatedNonProduction, cashPaymentsEnabled } = require("../config/runtime-safety");
const { grantMembership } = require("../domain/product-membership");
const { enqueueMembershipSync } = require("../domain/pospal-membership");
const wechatOrders = require("../domain/wechat-orders");
const { diagnostic: lfwinDiagnostic } = require("./lfwin-diagnostic");
// Payment signatures belong only in the owned initiation response, never in
// payment metadata (which list and finance APIs serialize). Restarting safely
// loses this short-lived cache and requires manual recovery of that old order.
const miniPaymentCache = new WeakMap();

function listUserPayments(state, userId) {
  return state.paymentLedger.filter((payment) => payment.userId === userId);
}

function createPaymentNo() {
  return `PAY${Date.now()}${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
}

function createGoodsPayment(state, orderId, input = {}, { persist = saveState } = {}) {
  if (!isolatedNonProduction() && String(input.channel || "mock_pay").startsWith("mock")) return { ok: false, status: 400, error: "Mock payment is disabled outside an isolated test environment" };
  const order = orderRepository.findById(state, orderId);
  if (!order) return { ok: false, status: 404, error: "订单不存在" };
  if (!cashPaymentsEnabled() && Number(order.cashAmount || 0) > 0) return { ok: false, status: 503, error: "当前环境已关闭现金支付" };
  if (isBusy(order)) return { ok: false, status: 409, error: "订单操作处理中" };
  if (order.status === "paid") {
    const existingPaid = state.paymentLedger.find((payment) => payment.orderId === order.id && payment.status === "paid" && payment.direction === "in");
    if (existingPaid) return { ok: true, payment: existingPaid, idempotent: true };
  }
  if (order.status !== "pending_payment") return { ok: false, status: 400, error: "订单状态不允许创建支付单" };
  const pending = state.paymentLedger.find(item => item.orderId === order.id && item.status === "pending");
  if (pending) return { ok: true, payment: pending, idempotent: true };

  const idempotencyKey = input.idempotencyKey || `payment:goods:${order.id}`;
  const existing = state.paymentLedger.find((payment) => payment.idempotencyKey === idempotencyKey);
  if (existing) return existing.userId === order.userId && existing.orderId === order.id ? { ok: true, payment: existing, idempotent: true } : { ok: false, status: 409, error: "支付请求标识已被使用" };

  const now = new Date().toISOString();
  const payment = {
    id: nextId("pay"),
    payNo: createPaymentNo(),
    orderId: order.id,
    userId: order.userId,
    payScene: order.paymentMode === "points_plus_cash" ? "cash_diff" : "goods_cash",
    direction: "in",
    amount: order.cashAmount || 0,
    pointAmount: order.pointAmount || 0,
    channel: input.channel || "mock_pay",
    status: "pending",
    idempotencyKey,
    metadata: { orderPaymentMode: order.paymentMode },
    createdAt: now,
    updatedAt: now
  };
  ledgerRepository.addPaymentEntry(state, payment);
  persist();
  return { ok: true, payment };
}

function createMemberPayment(state, user, input = {}) {
  if (input.paymentMode !== "pure_points") return { ok: false, status: 403, error: "已停止直接付费开通会员，请购买买商品送会员专区商品，或使用积分开通" };
  const months = Number(input.months || 1);
  if (!Number.isInteger(months) || months < 1 || months > 12) return { ok: false, status: 400, error: "会员月数必须为 1 至 12" };
  const pointsRequired = Math.max(0, Math.floor(Number(state.config.membershipMonthlyPoints || 0) * months));
  const paymentMode = "pure_points";
  const idempotencyKey = input.idempotencyKey || `payment:member:${user.id}:${months}:${Date.now()}`;
  const existing = state.paymentLedger.find((payment) => payment.idempotencyKey === idempotencyKey);
  if (existing) return existing.userId === user.id && existing.payScene === "member_open"
    && existing.metadata?.paymentMode === "pure_points" && Number(existing.metadata?.months) === months
    ? { ok: true, payment: existing, idempotent: true } : { ok: false, status: 409, error: "支付请求标识已被用于其他开通方式或时长" };
  if (!Number.isSafeInteger(pointsRequired) || !pointsRequired || user.points < pointsRequired) return { ok: false, status: 400, error: pointsRequired ? `积分不足，开通需要 ${pointsRequired} 积分` : "后台尚未配置积分开通会员" };

  // Reconcile a historical cash payment before granting another membership.
  const pending = state.paymentLedger.find(payment => payment.userId === user.id && payment.payScene === "member_open" && payment.status === "pending" && payment.direction === "in");
  if (pending) {
    return { ok: false, status: 409, error: "存在历史会员订单待核对，请查询付款结果或联系客服处理" };
  }

  const now = new Date().toISOString();
  const payment = {
    id: nextId("pay"),
    payNo: createPaymentNo(),
    orderId: null,
    userId: user.id,
    payScene: "member_open",
    direction: "in",
    amount: 0,
    pointAmount: 0,
    channel: "points",
    status: "paid",
    idempotencyKey,
    metadata: { months, paymentMode, pointsRequired, pointAmount: pointsRequired },
    createdAt: now,
    updatedAt: now
  };
  ledgerRepository.addPaymentEntry(state, payment);
  if (payment.status === "paid") {
    const result = applyPaidPayment(state, payment);
    if (!result.ok) return result;
    payment.callbackTime = now;
  }
  saveState();
  return { ok: true, payment };
}

async function initiateLfwinPayment(state, payNo, input = {}, client = createLfwinClient()) {
  const payment = state.paymentLedger.find((item) => item.payNo === payNo || item.id === payNo);
  if (!payment) return { ok: false, status: 404, error: "Payment not found" };
  const entity = state.orders.find(item => item.id === payment.orderId) || payment;
  return exclusive(entity, () => initiateLfwinLocked(state, payment, input, client));
}

async function initiateLfwinLocked(state, payment, input, client) {
  if (payment.payScene === "member_open") return { ok: false, status: 403, error: "已停止会员直接付费，历史订单仅支持查询付款结果和售后处理" };
  if (payment.status !== "pending") return { ok: false, status: 400, error: "Payment is not pending" };
  if (!cashPaymentsEnabled() && Number(payment.amount || 0) > 0) return { ok: false, status: 503, error: "当前环境已关闭现金支付" };
  if (payment.orderId && state.orders.find(order => order.id === payment.orderId)?.status !== "pending_payment") return { ok: false, status: 409, error: "订单状态已变更" };

  // A local configuration failure must not become an uncertain provider order.
  if (typeof client.isConfigured === "function" && !client.isConfigured()) return { ok: false, status: 503, error: "支付服务尚未配置，请联系管理员；测试环境请启用测试支付" };
  if (["sending", "unknown"].includes(payment.metadata?.lfwin?.submissionState)) {
    const previous = findPaymentException(state, payment.id, "payment_initiation_uncertain")?.payload?.diagnostic;
    return { ok: false, status: 409, error: previous?.category === "settlement_configuration" ? `${previous.message}（-5039）` : "上次支付发起结果待核对，请先查询付款结果" };
  }
  if (payment.metadata?.lfwin?.providerOrderNo || payment.metadata?.lfwin?.submissionState) {
    const current = await queryLfwinPayment(state, payment.payNo, client);
    if (!current.ok) return current;
    if (payment.status === "paid") return { ok: true, payment, provider: { requestPayment: null } };
    const cached = miniPaymentCache.get(payment);
    if (cached && input.method === "wechat_mini" && cached.appId === input.appId && cached.openId === input.openId
      && cached.expiresAt > Date.now() && cached.providerOrderNo === payment.metadata.lfwin.providerOrderNo
      && String(current.provider?.status) === "0" && sameAmount(payment.amount, current.provider?.amount)
      && sameAmount(payment.amount, cached.amount)) {
      return { ok: true, payment, provider: { orderId: cached.providerOrderNo, requestPayment: { ...cached.fields } }, idempotent: true };
    }
    miniPaymentCache.delete(payment);
    return { ok: false, status: 409, error: "该支付单已提交，当前无法恢复支付参数，请联系客服核对后处理，请勿重复付款" };
  }
  const expiresAt = new Date(Math.min(Date.now() + 10 * 60 * 1000, input.expireAt ? new Date(input.expireAt).getTime() : Infinity));
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) return { ok: false, status: 400, error: "支付有效期无效，请重新发起" };
  payment.metadata = { ...(payment.metadata || {}), lfwin: {
    ...(payment.metadata?.lfwin || {}), submissionState: "sending", requestedAt: new Date().toISOString()
  } };
  wechatOrders.captureRequestIdentity(state, payment, input);
  // Persist intent before contacting a provider: a timeout is not proof of failure.
  await saveState();

  try {
    const response = await client.createPayment({
      method: input.method || "qrcode",
      service: input.service,
      amount: payment.amount,
      merchantOrderNo: payment.payNo,
      notifyUrl: process.env.LFWIN_NOTIFY_URL,
      description: input.description || payment.payScene,
      expireAt: expiresAt,
      appId: input.appId,
      openId: input.openId,
      buyerId: input.buyerId,
      buyerOpenId: input.buyerOpenId,
      attach: payment.payNo
    });
    payment.channel = `lfwin_${input.method || "qrcode"}`;
    payment.metadata = {
      ...(payment.metadata || {}),
      lfwin: {
        providerOrderNo: response.orderid,
        submissionState: response.orderid ? "submitted" : "unknown",
        service: response.service,
        method: input.method || "qrcode",
        requestedAt: new Date().toISOString()
      }
    };
    payment.updatedAt = new Date().toISOString();
    await saveState();
    const requestPayment = input.method === "wechat_mini" ? parseMiniPayment(response) : null;
    if (requestPayment && response.orderid) {
      miniPaymentCache.set(payment, { appId: input.appId, openId: input.openId,
        providerOrderNo: response.orderid, amount: payment.amount, expiresAt: expiresAt.getTime(), fields: { ...requestPayment } });
      const expiryTimer = setTimeout(() => miniPaymentCache.delete(payment), Math.max(0, expiresAt.getTime() - Date.now()));
      expiryTimer.unref();
    }
    return {
      ok: true,
      payment,
      provider: {
        orderId: response.orderid,
        qrCode: response.qr_code,
        codeUrl: response.code_url,
        paymentUrl: response.pay_url || response.code_url,
        expiresAt: response.time_expire || null,
        requestPayment
      }
    };
  } catch (error) {
    payment.metadata.lfwin.submissionState = "unknown";
    const failure = providerFailure(error, "支付发起结果待核对，请查询付款结果");
    recordProviderFailure(state, payment, "payment_initiation_uncertain", error);
    await saveState();
    return failure;
  }
}

async function queryLfwinPayment(state, payNo, client = createLfwinClient()) {
  const payment = state.paymentLedger.find((item) => item.payNo === payNo || item.id === payNo);
  if (!payment) return { ok: false, status: 404, error: "Payment not found" };
  if (!payment.metadata?.lfwin?.providerOrderNo && !payment.metadata?.lfwin?.submissionState) return { ok: false, status: 400, error: "Payment has not been submitted to LFWin" };
  try {
    const response = await client.queryPayment({
      providerOrderNo: payment.metadata.lfwin.providerOrderNo,
      merchantOrderNo: payment.payNo,
      orderTime: payment.createdAt
    });
    if (response.mch_orderid && response.mch_orderid !== payment.payNo) return { ok: false, status: 400, error: "Payment order identity mismatch" };
    if (payment.metadata.lfwin.providerOrderNo && response.orderid && response.orderid !== payment.metadata.lfwin.providerOrderNo) return { ok: false, status: 400, error: "Payment order identity mismatch" };
    const metadataChanged = response.orderid && (payment.metadata.lfwin.providerOrderNo !== response.orderid || payment.metadata.lfwin.submissionState !== 'submitted');
    if (response.orderid) {
      payment.metadata.lfwin.providerOrderNo = response.orderid;
      payment.metadata.lfwin.submissionState = "submitted";
    }
    if (String(response.paystatus) === "1") {
      const result = applyLfwinPaymentNotification(state, response, client, { persist: () => {} });
      await saveState();
      return result;
    }
    if (metadataChanged) await saveState();
    return { ok: true, payment, provider: publicPaymentProvider(response) };
  } catch (error) {
    recordProviderFailure(state, payment, "payment_query_failed", error);
    await saveState();
    return providerFailure(error, "查询支付结果失败，请稍后重试");
  }
}

async function closeLfwinPayment(state, payNo, client = createLfwinClient()) {
  const payment = state.paymentLedger.find((item) => item.payNo === payNo || item.id === payNo);
  if (!payment) return { ok: false, status: 404, error: "Payment not found" };
  if (payment.status !== "pending") return { ok: false, status: 400, error: "Payment is not pending" };
  if (!payment.metadata?.lfwin?.providerOrderNo) return { ok: false, status: 400, error: "Payment has not been submitted to LFWin" };
  try {
    const provider = await client.closePayment({
      providerOrderNo: payment.metadata.lfwin.providerOrderNo,
      merchantOrderNo: payment.payNo,
      orderTime: payment.createdAt
    });
    return { ok: true, payment, provider: publicPaymentProvider(provider) };
  } catch (error) {
    return providerFailure(error, "关闭支付订单失败，请稍后重试");
  }
}

function applyLfwinPaymentNotification(state, payload, client = createLfwinClient(), { persist = saveState } = {}) {
  if (!client.verifyNotification(payload)) return { ok: false, status: 400, error: "Invalid LFWin signature" };
  const merchantNo = typeof payload.mch_orderid === "string" && payload.mch_orderid.trim() ? payload.mch_orderid : null;
  const providerNo = typeof payload.orderid === "string" && payload.orderid.trim() ? payload.orderid : null;
  if (!merchantNo && !providerNo) return { ok: false, status: 400, error: "Missing payment order identity" };
  const payment = state.paymentLedger.find((item) => (merchantNo && item.payNo === merchantNo) || (providerNo && item.metadata?.lfwin?.providerOrderNo === providerNo));
  if (!payment) return { ok: false, status: 404, error: "Payment not found" };
  if ((payload.mch_orderid && payload.mch_orderid !== payment.payNo) || (payment.metadata?.lfwin?.providerOrderNo && payload.orderid && payload.orderid !== payment.metadata.lfwin.providerOrderNo)) return { ok: false, status: 400, error: "Payment order identity mismatch" };
  if (payment.status === "paid") {
    if (String(payload.paystatus) === "1" && sameAmount(payment.amount, payload.pri_paymoney ?? payload.paymoney)) {
      if (!wechatOrders.capturePaymentIdentity(state, payment, payload)) return { ok: false, status: 400, error: "WeChat transaction identity mismatch" };
      const order = state.orders.find(row => row.id === payment.orderId);
      if (order) wechatOrders.enqueue(state, order);
      persist();
    }
    return { ok: true, payment, result: getPaymentResult(state, payment), idempotent: true };
  }
  if (payment.status !== "pending") return { ok: false, status: 400, error: "Payment is not pending" };
  if (String(payload.paystatus) !== "1") return { ok: false, status: 400, error: "Payment notification is not successful" };
  if (!sameAmount(payment.amount, payload.pri_paymoney ?? payload.paymoney)) return { ok: false, status: 400, error: "Payment amount mismatch" };
  if (!wechatOrders.capturePaymentIdentity(state, payment, payload)) return { ok: false, status: 400, error: "WeChat transaction identity mismatch" };

  const result = applyPaidPayment(state, payment);
  if (!result.ok) {
    createPaymentException(state, payment, "payment_settlement_failed", "平台已付款，本地入账待核对", { error: result.error, providerOrderNo: payload.orderid });
    return result;
  }
  payment.status = "paid";
  miniPaymentCache.delete(payment);
  payment.callbackTime = new Date().toISOString();
  payment.updatedAt = payment.callbackTime;
  payment.thirdTradeNo = payload.trade_no || payload.orderid;
  if (result.order) require("./print-model").enqueueAuto(state, result.order);
  payment.metadata = {
    ...(payment.metadata || {}),
    lfwin: {
      ...(payment.metadata?.lfwin || {}),
      providerOrderNo: payload.orderid || payment.metadata?.lfwin?.providerOrderNo,
      paidAt: payload.paytime || null
    }
  };
  if (result.order) wechatOrders.enqueue(state, result.order);
  persist();
  return { ok: true, payment, result };
}

function mockPaymentCallback(state, payNo, input = {}) {
  if (!isolatedNonProduction()) return { ok: false, status: 403, error: "当前环境禁止模拟支付" };
  const payment = state.paymentLedger.find((item) => item.payNo === payNo || item.id === payNo);
  if (!payment) return { ok: false, status: 404, error: "支付单不存在" };
  if (payment.status === "paid") return { ok: true, payment, result: getPaymentResult(state, payment), idempotent: true };
  if (payment.payScene === "member_open") return { ok: false, status: 403, error: "已停止会员直接付费，不支持模拟支付历史会员订单" };
  if (payment.status !== "pending") return { ok: false, status: 400, error: "支付单状态不允许回调" };

  const now = new Date().toISOString();
  if (input.status === "failed") {
    payment.status = "failed";
    payment.callbackTime = now;
    payment.updatedAt = now;
    payment.thirdTradeNo = input.thirdTradeNo || `MOCK_FAIL_${payment.payNo}`;
    createPaymentException(state, payment, "payment_callback_failed", "支付回调失败，等待财务人工确认", {
      callbackStatus: input.status,
      thirdTradeNo: payment.thirdTradeNo
    });
    saveState();
    return { ok: true, payment, exception: findPaymentException(state, payment.id, "payment_callback_failed") };
  }

  const result = applyPaidPayment(state, payment);
  if (!result.ok) return result;
  payment.status = "paid";
  payment.callbackTime = now;
  payment.updatedAt = now;
  payment.thirdTradeNo = input.thirdTradeNo || `MOCK_${payment.payNo}`;
  if (result.order) require("./print-model").enqueueAuto(state, result.order);

  saveState();
  return { ok: true, payment, result };
}

function parseMiniPayment(response) {
  let data = response.pay_info || response.payInfo || response;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return null; }
  }
  if (!data || typeof data !== "object") return null;
  const fields = { timeStamp: String(data.timeStamp || ""), nonceStr: data.nonceStr, package: data.package, signType: data.signType || "RSA", paySign: data.paySign };
  if (!/^\d+$/.test(fields.timeStamp) || !fields.nonceStr || !String(fields.package || "").startsWith("prepay_id=") || !fields.paySign || !["RSA", "MD5", "HMAC-SHA256"].includes(fields.signType)) return null;
  return fields;
}

function publicPaymentProvider(response = {}) {
  return {
    orderId: response.orderid || null,
    status: response.paystatus ?? response.status ?? null,
    amount: response.paymoney ?? response.pri_paymoney ?? null
  };
}

function providerFailure(error, message) {
  const rawStatus = error?.providerResponse?.status;
  const providerStatus = rawStatus !== undefined && /^[A-Za-z0-9_-]{1,32}$/.test(String(rawStatus))
    ? String(rawStatus)
    : undefined;
  const detail = lfwinDiagnostic(error);
  return { ok: false, status: 502, error: detail.category !== "provider_error" ? `${detail.message}（${detail.code}）` : message,
    ...(providerStatus ? { providerStatus } : {}) };
}

function recordProviderFailure(state, payment, type, error) {
  const detail = lfwinDiagnostic(error);
  const exception = createPaymentException(state, payment, type, "支付接口异常，请按商户单号核对通道结果", {
    error: detail.providerStatus || "provider_error", diagnostic: detail
  });
  exception.payload.diagnostic = detail;
  exception.updatedAt = new Date().toISOString();
}

function cancelTimedOutPayments(state, input = {}) {
  const configuredTimeout = input.timeoutMinutes !== undefined
    ? input.timeoutMinutes
    : state.config?.paymentTimeoutMinutes;
  // Only an explicit zero disables the sweep. Legacy persisted configs may
  // contain null, which must continue using the 30-minute default.
  if (configuredTimeout !== null && configuredTimeout !== undefined && Number(configuredTimeout) === 0) {
    return { ok: true, timeoutMinutes: 0, cancelled: [] };
  }
  const timeoutMinutes = Math.max(1, Number(configuredTimeout || 30));
  const now = new Date(input.now || Date.now());
  const cutoff = now.getTime() - timeoutMinutes * 60 * 1000;
  const cancelled = [];

  for (const payment of state.paymentLedger) {
    if (payment.status !== "pending") continue;
    // Real provider orders must be queried/closed remotely before stock or
    // reserved points are released. Never expire them based on a local clock.
    if (payment.metadata?.lfwin?.providerOrderNo || payment.metadata?.lfwin?.submissionState || isBusy(state.orders.find(item => item.id === payment.orderId) || payment)) continue;
    const createdAt = new Date(payment.createdAt || payment.updatedAt || now).getTime();
    if (!Number.isFinite(createdAt) || createdAt > cutoff) continue;

    payment.status = "cancelled";
    payment.updatedAt = now.toISOString();
    payment.metadata = {
      ...(payment.metadata || {}),
      cancelledReason: "payment_timeout",
      timeoutMinutes
    };
    const orderCancelResult = cancelPendingPaymentOrder(state, payment, now);
    createPaymentException(state, payment, "payment_timeout_cancelled", "支付单超时未回调，已取消并进入异常补偿队列", {
      timeoutMinutes,
      createdAt: payment.createdAt,
      orderCancelled: Boolean(orderCancelResult.orderCancelled),
      stockRestored: orderCancelResult.stockRestored
    });
    cancelled.push(payment);
  }

  if (cancelled.length) saveState();
  return { ok: true, timeoutMinutes, cancelled };
}

function cancelPendingPaymentOrder(state, payment, now) {
  if (!payment.orderId) return { orderCancelled: false, stockRestored: 0 };
  const order = orderRepository.findById(state, payment.orderId);
  if (!order || order.status !== "pending_payment") return { orderCancelled: false, stockRestored: 0 };
  releaseOrderPoints(state, order);

  let stockRestored = 0;
  for (const item of order.items || []) {
    const product = productRepository.findById(state, item.productId);
    if (!product) continue;
    const quantity = Math.max(1, Number(item.quantity || 1));
    const stockBefore = Number(product.stock || 0);
    productRepository.incrementStock(product, quantity);
    inventoryRepository.addEntry(state, {
      product,
      changeType: "order_restore",
      quantityDelta: quantity,
      stockBefore,
      stockAfter: Number(product.stock || 0),
      reason: `支付超时取消回补 ${order.id}`,
      operatorRoleId: "system"
    });
    stockRestored += quantity;
  }

  const previousFulfillmentStatus = order.fulfillmentStatus;
  order.status = "cancelled";
  order.cancelledAt = now.toISOString();
  order.cancelReason = "payment_timeout";
  logOrderStatus(state, order, {
    fromStatus: "pending_payment",
    toStatus: "cancelled",
    fromFulfillmentStatus: previousFulfillmentStatus,
    toFulfillmentStatus: previousFulfillmentStatus,
    reason: `支付超时 ${payment.payNo || payment.id}，订单取消并释放库存`
  });
  return { orderCancelled: true, stockRestored };
}

function applyPaidPayment(state, payment) {
  if (payment.payScene === "member_open") {
    const user = userRepository.findById(state, payment.userId);
    if (!user) return { ok: false, status: 400, error: "会员支付用户不存在" };
    const months = Math.max(1, Number(payment.metadata?.months || 1));
    const pointAmount = Math.max(0, Number(payment.metadata?.pointAmount || 0));
    if (pointAmount) {
      const pointKey = `member:${payment.id}:points`;
      if (!state.pointLedger.some(entry => entry.idempotencyKey === pointKey)) {
        if (user.points < pointAmount) return { ok: false, status: 409, error: "会员积分不足，无法完成结算" };
        user.points -= pointAmount;
        ledgerRepository.addPointEntry(state, { id: nextId("pt"), userId: user.id, changeType: "member_open", direction: "out", points: pointAmount, balanceAfter: user.points, bizNo: payment.payNo, idempotencyKey: pointKey, createdAt: new Date().toISOString() });
      }
    }
    const until = user.memberUntil && new Date(user.memberUntil) > new Date() ? new Date(user.memberUntil) : new Date();
    until.setDate(until.getDate() + months * 30);
    user.role = "member";
    user.memberUntil = until.toISOString();
    enqueueMembershipSync(state, user, `payment:${payment.id}`);
    return { ok: true, user: publicUser(user) };
  }

  const order = orderRepository.findById(state, payment.orderId);
  if (!order) return { ok: false, status: 400, error: "支付单关联订单不存在" };
  if (order.status === "paid") return { ok: true, order, idempotent: true };
  if (order.status !== "pending_payment") return { ok: false, status: 400, error: "订单状态不允许支付成功" };

  const payingUser = userRepository.findById(state, order.userId);
  if (!payingUser) return { ok: false, status: 400, error: "订单用户不存在" };
  if (order.paymentMode === "points_plus_cash" && !order.pointsReserved && payingUser.points < order.pointAmount) return { ok: false, status: 409, error: "历史订单积分不足，需人工核对已支付款项" };

  const previousFulfillmentStatus = order.fulfillmentStatus;
  order.status = "paid";
  order.fulfillmentStatus = order.fulfillmentType === "pickup" ? "pending_pickup" : "pending_ship";
  order.pickupCode = order.fulfillmentType === "pickup" ? createPickupCode() : null;

  if (order.paymentMode === "points_plus_cash" && order.pointAmount > 0 && !order.pointsReserved) {
    const user = userRepository.findById(state, order.userId);
    if (!user) return { ok: false, status: 400, error: "订单用户不存在" };
    const pointKey = `order:${order.id}:points_after_cash`;
    if (!state.pointLedger.some((entry) => entry.idempotencyKey === pointKey)) {
      user.points -= order.pointAmount;
      ledgerRepository.addPointEntry(state, {
        id: nextId("pt"),
        userId: user.id,
        changeType: "shopping_deduct",
        direction: "out",
        points: order.pointAmount,
        balanceAfter: user.points,
        bizNo: order.id,
        idempotencyKey: pointKey,
        createdAt: new Date().toISOString()
      });
    }
  }
  order.pointsReserved = false;
  grantMembership(state, order);

  logOrderStatus(state, order, {
    fromStatus: "pending_payment",
    toStatus: "paid",
    fromFulfillmentStatus: previousFulfillmentStatus,
    toFulfillmentStatus: order.fulfillmentStatus,
    reason: `${payment.channel} 支付回调成功`
  });
  return { ok: true, order };
}

function getPaymentResult(state, payment) {
  if (payment.payScene === "member_open") {
    const user = userRepository.findById(state, payment.userId);
    return user ? { user: publicUser(user) } : {};
  }
  const order = orderRepository.findById(state, payment.orderId);
  return order ? { order } : {};
}

function createPaymentException(state, payment, type, action, payload = {}) {
  const existing = findPaymentException(state, payment.id, type);
  if (existing) return existing;
  return createException(state, {
    type,
    bizNo: payment.payNo || payment.id,
    action,
    payload: {
      paymentId: payment.id,
      payNo: payment.payNo,
      orderId: payment.orderId,
      userId: payment.userId,
      payScene: payment.payScene,
      channel: payment.channel,
      amount: payment.amount,
      pointAmount: payment.pointAmount,
      idempotencyKey: payment.idempotencyKey,
      compensationIdempotencyKey: `exception:${type}:${payment.id}`,
      ...payload
    }
  });
}

function findPaymentException(state, paymentId, type) {
  return state.exceptions.find((item) => item.type === type && item.payload?.paymentId === paymentId);
}

function roundMoney(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

function sameAmount(left, right) {
  const cents = value => {
    if (!["string", "number"].includes(typeof value) || !/^\d+(?:\.\d{1,2})?$/.test(String(value))) return null;
    const amount = Math.round(Number(value) * 100);
    return Number.isSafeInteger(amount) ? amount : null;
  };
  const expected = cents(left);
  const received = cents(right);
  return expected !== null && received !== null && expected === received;
}

module.exports = {
  listUserPayments,
  createGoodsPayment,
  createMemberPayment,
  initiateLfwinPayment,
  queryLfwinPayment,
  closeLfwinPayment,
  applyLfwinPaymentNotification,
  mockPaymentCallback,
  cancelTimedOutPayments
};
