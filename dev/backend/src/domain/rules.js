const crypto = require("node:crypto");
const { nextId, saveState } = require("../data/store");
const userRepository = require("../repositories/user-repository");
const productRepository = require("../repositories/product-repository");
const orderRepository = require("../repositories/order-repository");
const ledgerRepository = require("../repositories/ledger-repository");
const inventoryRepository = require("../repositories/inventory-repository");
const { zonedTimeToUtc } = require("../time-zone");
const { cashPaymentsEnabled, productionLike } = require("../config/runtime-safety");
const { isGiftProduct, grantMembership } = require("./product-membership");

function isMember(user) {
  return Boolean(user.memberUntil && new Date(user.memberUntil).getTime() > Date.now());
}

function calcDeliveryDate(config, createdAt = new Date()) {
  const timeZone = config.deliveryTimeZone || "Asia/Shanghai";
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false
  }).formatToParts(new Date(createdAt)).filter(item => item.type !== "literal").map(item => [item.type, item.value]));
  const cutoffHour = Number.isFinite(Number(config.deliveryCutoffHour)) ? Number(config.deliveryCutoffHour) : 5;
  const target = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day)));
  if (Number(parts.hour) >= cutoffHour) target.setUTCDate(target.getUTCDate() + 1);
  return target.toISOString().slice(0, 10);
}

function deliveryFeeFor(config, merchandiseCashAmount) {
  if (!config.deliveryFeeEnabled) return 0;
  const amount = Number(merchandiseCashAmount || 0);
  const tiers = Array.isArray(config.deliveryFeeTiers)
    ? config.deliveryFeeTiers
      .map(item => ({ minAmount: Number(item?.minAmount), fee: Number(item?.fee) }))
      .filter(item => Number.isFinite(item.minAmount) && item.minAmount >= 0 && Number.isFinite(item.fee) && item.fee >= 0)
      .sort((a, b) => a.minAmount - b.minAmount)
    : [];
  if (tiers.length) {
    const match = tiers.filter(item => amount >= item.minAmount).at(-1);
    if (match) return roundMoney(match.fee);
  }
  const freeThreshold = Number(config.deliveryFreeThreshold);
  if (Number.isFinite(freeThreshold) && freeThreshold > 0 && amount >= freeThreshold) return 0;
  return roundMoney(Math.max(0, Number(config.deliveryFee || 0)));
}

function createPickupCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function assertCanCreateOrder(state, user, payload) {
  if (!user) return { ok: false, error: "用户不存在" };
  if (!payload || !Array.isArray(payload.items) || payload.items.length === 0) {
    return { ok: false, error: "请选择商品" };
  }

  const paymentMode = payload.paymentMode || "pure_points";
  const fulfillmentType = payload.fulfillmentType || "pickup";
  if (!cashPaymentsEnabled() && paymentMode !== "pure_points") return { ok: false, error: "当前环境已关闭现金支付" };
  if (!["pure_points", "cash", "points_plus_cash"].includes(paymentMode)) return { ok: false, error: "支付方式无效" };
  const giftPurchase = paymentMode === "cash" && payload.items.every(item => isGiftProduct(productRepository.findActiveById(state, item.productId)));
  if (paymentMode !== "pure_points" && !isMember(user) && !giftPurchase) return { ok: false, error: "普通商品现金购物需要有效会员；可购买买商品送会员专区商品获赠会员，或使用积分开通" };
  if (!["pickup", "delivery"].includes(fulfillmentType)) return { ok: false, error: "配送方式无效" };
  if (fulfillmentType === "pickup" && !state.config.pickupEnabled) return { ok: false, error: "自提暂未开放" };
  if (fulfillmentType === "delivery" && !state.config.deliveryEnabled) return { ok: false, error: "送货上门暂未开放" };
  if (fulfillmentType === "pickup" && !state.pickupSites.some(site => site.id === (payload.pickupSiteId || "site_001") && site.enabled)) return { ok: false, error: "自提点不存在或已停用" };
  let savedAddress = null;
  if (fulfillmentType === "delivery" && payload.addressId) {
    savedAddress = state.addresses.find((address) => address.id === payload.addressId && address.userId === user.id);
    if (!savedAddress) return { ok: false, error: "配送地址不存在或不属于当前用户" };
    if (savedAddress.inServiceRange === false) return { ok: false, error: "当前地址不在配送服务范围内" };
  }
  if (fulfillmentType === "delivery" && (state.config.deliveryRequireSavedAddress === true || productionLike()) && !payload.addressId) {
    return { ok: false, error: "配送请先选择已保存且通过服务范围校验的收货地址" };
  }
  if (fulfillmentType === "delivery" && !String(payload.deliveryAddress || "").trim()) return { ok: false, error: "请填写配送地址" };

  if (fulfillmentType === "delivery" && (!Array.isArray(state.config.deliveryTimeSlots) || !state.config.deliveryTimeSlots.length || (payload.deliveryTimeSlot && !state.config.deliveryTimeSlots.includes(payload.deliveryTimeSlot)))) {
    return { ok: false, error: "配送时间段无效，请重新选择" };
  }

  let cashAmount = 0;
  let pointAmount = 0;
  let pointsRequired = 0;
  let deliveryFee = 0;
  let membershipGiftDays = 0;
  const items = [];
  const seenProducts = new Set();

  for (const item of payload.items) {
    const product = productRepository.findActiveById(state, item.productId);
    const quantity = Number(item.quantity ?? 1);
    if (!Number.isSafeInteger(quantity) || quantity < 1) return { ok: false, error: "商品数量必须是正整数" };
    if (seenProducts.has(item.productId)) return { ok: false, error: "同一商品请合并数量后提交" };
    seenProducts.add(item.productId);
    if (!product) return { ok: false, error: `商品不存在: ${item.productId}` };
    const quota = require('./product-purchase-limit').checkPurchaseLimit(state, user.id, product, quantity);
    if (!quota.ok) return quota;
    if (product.purePointsOnly && paymentMode !== "pure_points") return { ok: false, error: "纯积分商品不支持现金或现金补差" };
    if (product.stock < quantity) return { ok: false, error: `${product.name} 库存不足` };

    items.push({ productId: product.id, quantity, title: product.name, productSnapshot: require("./order-item-view").productSnapshot(product) });

    if (paymentMode === "cash") {
      if (!isMember(user) && !giftPurchase) return { ok: false, error: "现金购物需要先开通月会员" };
      if (!product.supportsCash || product.cashPrice == null) return { ok: false, error: `${product.name} 不支持现金购买` };
      cashAmount += product.cashPrice * quantity;
      if (isGiftProduct(product)) membershipGiftDays += product.membershipGiftDays * quantity;
    } else if (paymentMode === "points_plus_cash") {
      if (!isMember(user)) return { ok: false, error: "积分不足现金补差需要先开通月会员" };
      if (!product.supportsPoints) return { ok: false, error: `${product.name} 不支持积分抵扣` };
      pointsRequired += product.pointsPrice * quantity;
    } else {
      if (!product.supportsPoints) return { ok: false, error: `${product.name} 不支持积分兑换` };
      pointAmount += product.pointsPrice * quantity;
    }
  }

  if (paymentMode === "points_plus_cash") {
    pointAmount = Math.min(user.points, pointsRequired);
    cashAmount += Math.max(0, pointsRequired - pointAmount) / 10;
  }

  if (paymentMode === "pure_points" && user.points < pointAmount) {
    return { ok: false, error: "积分不足，纯积分兑换不支持现金补差" };
  }

  if (fulfillmentType === "delivery" && state.config.deliveryFeeEnabled && paymentMode !== "pure_points") {
    if (!isMember(user) && !giftPurchase) return { ok: false, error: "配送费现金支付需要会员" };
    deliveryFee = deliveryFeeFor(state.config, cashAmount);
    cashAmount += deliveryFee;
  }

  const cashOrderAmountLimit = Number(state.config.cashOrderMaxAmount ?? 500);
  const cashDailyAmountLimit = Number(state.config.cashDailyMaxAmount ?? 500);
  if (cashAmount > 0 && (!Number.isFinite(cashOrderAmountLimit) || cashOrderAmountLimit <= 0 || cashAmount > cashOrderAmountLimit)) {
    return { ok: false, error: `单笔现金订单金额不能超过 ${cashOrderAmountLimit || 500} 元` };
  }
  if (cashAmount > 0 && Number.isFinite(cashDailyAmountLimit) && cashDailyAmountLimit > 0) {
    const timeZone = state.config.deliveryTimeZone || "Asia/Shanghai";
    const localDate = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const [year, month, day] = localDate.split("-").map(Number);
    const dayRange = { start: zonedTimeToUtc(year, month, day, 0, 0, 0, timeZone) };
    dayRange.end = zonedTimeToUtc(year, month, day + 1, 0, 0, 0, timeZone);
    const usedToday = state.orders
      .filter((order) => order.userId === user.id && Number(order.cashAmount || 0) > 0 && !["cancelled", "closed", "refunded"].includes(order.status))
      .filter((order) => {
        const created = new Date(order.createdAt || 0);
        return created >= dayRange.start && created < dayRange.end;
      })
      .reduce((sum, order) => sum + Number(order.cashAmount || 0), 0);
    if (usedToday + cashAmount > cashDailyAmountLimit + 0.005) return { ok: false, error: `每日现金购买金额不能超过 ${cashDailyAmountLimit} 元` };
  }

  if (!Number.isSafeInteger(membershipGiftDays) || membershipGiftDays > 36500) return { ok: false, error: "单笔赠送会员时长不能超过 36500 天，请减少数量" };
  return { ok: true, items, giftPurchase, membershipGiftDays, cashAmount: roundMoney(cashAmount), pointAmount, paymentMode, fulfillmentType, deliveryFee, addressId: savedAddress?.id || null };
}

function createOrder(state, userId, payload, { persist = saveState } = {}) {
  if (payload?.idempotencyKey) {
    const existing = state.orders.find(order => order.userId === userId && order.idempotencyKey === payload.idempotencyKey);
    if (existing) {
      const itemKey = items => Array.isArray(items) ? JSON.stringify(items.map(item => ({ productId: item?.productId, quantity: Number(item?.quantity ?? 1) })).sort((a, b) => String(a.productId).localeCompare(String(b.productId)))) : null;
      const type = payload.fulfillmentType || "pickup";
      const matches = itemKey(existing.items) === itemKey(payload.items) && existing.paymentMode === (payload.paymentMode || "pure_points") && existing.fulfillmentType === type && (type === "pickup" ? existing.pickupSiteId === (payload.pickupSiteId || "site_001") : String(existing.deliveryAddress || "").trim() === String(payload.deliveryAddress || "").trim() && (existing.addressId || null) === (payload.addressId || null)) && (!payload.deliveryTimeSlot || existing.deliveryTimeSlot === payload.deliveryTimeSlot);
      if (!matches) return { ok: false, status: 409, error: "该提交标识已用于其他订单内容，请先核对原订单" };
      return { ok: true, order: existing, idempotent: true };
    }
  }
  const user = userRepository.findById(state, userId);
  const check = assertCanCreateOrder(state, user, payload);
  if (!check.ok) return check;

  const now = new Date().toISOString();
  const isPurePoints = check.cashAmount === 0;
  const reservePoints = check.paymentMode === "points_plus_cash" && !isPurePoints && check.pointAmount > 0;
  const pickupSite = state.pickupSites.find((site) => site.id === (payload.pickupSiteId || "site_001"));
  const order = {
    id: nextId("TGG"),
    idempotencyKey: payload.idempotencyKey || null,
    userId,
    items: check.items,
    membershipGiftDays: check.membershipGiftDays,
    paymentMode: check.paymentMode,
    membershipRequired: check.paymentMode !== "pure_points" && !check.giftPurchase,
    cashAmount: check.cashAmount,
    pointAmount: check.pointAmount,
    pointsReserved: reservePoints,
    status: isPurePoints ? "paid" : "pending_payment",
    fulfillmentType: check.fulfillmentType,
    pickupSiteId: payload.pickupSiteId || "site_001",
    pickupSiteSnapshot: pickupSite
      ? {
          name: pickupSite.name,
          address: pickupSite.address,
          contactName: pickupSite.contactName,
          contactPhone: pickupSite.contactPhone
        }
      : null,
    pickupCode: isPurePoints ? createPickupCode() : null,
    addressId: check.addressId,
    deliveryAddress: payload.deliveryAddress || null,
    deliveryDate: check.fulfillmentType === "delivery" ? calcDeliveryDate(state.config) : null,
    deliveryTimeSlot: payload.deliveryTimeSlot || state.config.deliveryTimeSlots?.[0] || null,
    deliveryFee: check.deliveryFee || 0,
    fulfillmentStatus: isPurePoints
      ? check.fulfillmentType === "pickup"
        ? "pending_pickup"
        : "pending_ship"
      : "not_started",
    createdAt: now
  };

  for (const item of check.items) {
    const product = productRepository.findActiveById(state, item.productId);
    const stockBefore = Number(product.stock || 0);
    productRepository.decrementStock(product, item.quantity);
    inventoryRepository.addEntry(state, {
      product,
      changeType: "order_deduct",
      quantityDelta: -item.quantity,
      stockBefore,
      stockAfter: Number(product.stock || 0),
      reason: `订单提交扣减 ${order.id}`,
      operatorRoleId: "system"
    });
  }

  if (isPurePoints || reservePoints) {
    user.points -= check.pointAmount;
    ledgerRepository.addPointEntry(state, {
      id: nextId("pt"),
      userId,
      changeType: reservePoints ? "shopping_hold" : "exchange_deduct",
      direction: "out",
      points: check.pointAmount,
      balanceAfter: user.points,
      bizNo: order.id,
      idempotencyKey: `order:${order.id}:points`,
      createdAt: now
    });
  }

  orderRepository.add(state, order);
  if (order.status === "paid") require("../services/print-model").enqueueAuto(state, order);
  logOrderStatus(state, order, {
    fromStatus: null,
    toStatus: order.status,
    fromFulfillmentStatus: null,
    toFulfillmentStatus: order.fulfillmentStatus,
    reason: "用户提交订单"
  });
  persist();
  return { ok: true, order };
}

function payOrder(state, orderId) {
  const order = orderRepository.findById(state, orderId);
  if (!order) return { ok: false, error: "订单不存在" };
  const idempotencyKey = `order:${order.id}:pay`;
  const existingPayment = state.paymentLedger.find((item) => item.idempotencyKey === idempotencyKey);
  if (existingPayment && order.status === "paid") return { ok: true, order, idempotent: true };
  if (order.status !== "pending_payment") return { ok: false, error: "订单状态不允许支付" };

  order.status = "paid";
  const previousFulfillmentStatus = order.fulfillmentStatus;
  order.fulfillmentStatus = order.fulfillmentType === "pickup" ? "pending_pickup" : "pending_ship";
  order.pickupCode = order.fulfillmentType === "pickup" ? createPickupCode() : null;
  ledgerRepository.addPaymentEntry(state, {
    id: nextId("pay"),
    orderId,
    direction: "in",
    amount: order.cashAmount,
    channel: "mock_pay",
    status: "paid",
    idempotencyKey,
    createdAt: new Date().toISOString()
  });
  logOrderStatus(state, order, {
    fromStatus: "pending_payment",
    toStatus: "paid",
    fromFulfillmentStatus: previousFulfillmentStatus,
    toFulfillmentStatus: order.fulfillmentStatus,
    reason: "模拟现金支付成功"
  });
  require("../services/print-model").enqueueAuto(state, order);
  grantMembership(state, order);
  saveState();
  return { ok: true, order };
}

function logOrderStatus(state, order, input) {
  state.orderStatusLogs.unshift({
    id: nextId("osl"),
    orderId: order.id,
    operatorType: input.operatorType || "system",
    operatorId: input.operatorId || "system",
    fromStatus: input.fromStatus,
    toStatus: input.toStatus,
    fromFulfillmentStatus: input.fromFulfillmentStatus,
    toFulfillmentStatus: input.toFulfillmentStatus,
    reason: input.reason || "",
    createdAt: new Date().toISOString()
  });
}

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

module.exports = {
  isMember,
  calcDeliveryDate,
  deliveryFeeFor,
  createPickupCode,
  assertCanCreateOrder,
  createOrder,
  payOrder,
  logOrderStatus
};
