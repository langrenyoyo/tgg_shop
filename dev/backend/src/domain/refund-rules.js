const { nextId, saveState } = require("../data/store");
const userRepository = require("../repositories/user-repository");
const orderRepository = require("../repositories/order-repository");
const refundRepository = require("../repositories/refund-repository");
const ledgerRepository = require("../repositories/ledger-repository");
const productRepository = require("../repositories/product-repository");
const inventoryRepository = require("../repositories/inventory-repository");
const ticketRepository = require("../repositories/ticket-repository");
const { createException } = require("./exception-rules");
const { logOrderStatus } = require("./rules");
const { mockOperationsEnabled, productionLike } = require("../config/runtime-safety");
const { revokeMembership } = require("./product-membership");
const refundItems = require('./refund-items');

function createRefundRequest(state, userId, orderId, reason = "用户申请退款", input = {}) {
  const order = orderRepository.findById(state, orderId);
  if (!order) return { ok: false, status: 404, error: "订单不存在" };
  if (order.userId !== userId) return { ok: false, status: 403, error: "不能申请他人订单退款" };

  const user = userRepository.findById(state, userId);
  if (!user) return { ok: false, status: 404, error: "用户不存在" };

  if (input.idempotencyKey !== undefined && (typeof input.idempotencyKey !== 'string' || !/^[a-zA-Z0-9:_-]{8,100}$/.test(input.idempotencyKey))) return { ok: false, status: 400, error: '退款请求标识无效' };
  const sameSelection = refund => JSON.stringify((refund.items || order.items).map(row => [row.productId, row.quantity]).sort()) === JSON.stringify((input.items || refund.items || order.items).map(row => [row?.productId, row?.quantity]).sort());
  if (input.items !== undefined && !Array.isArray(input.items)) return { ok: false, status: 400, error: '请选择退款商品及数量' };
  if (input.idempotencyKey && state.refundOrders.some(row => row.idempotencyKey === input.idempotencyKey && (row.orderId !== order.id || row.userId !== userId))) return { ok: false, status: 409, error: '退款请求标识已被其他请求使用' };
  const replay = input.idempotencyKey && state.refundOrders.find(row => row.orderId === order.id && row.userId === userId && row.idempotencyKey === input.idempotencyKey);
  if (replay) return sameSelection(replay) ? { ok: true, refundOrder: replay, idempotent: true } : { ok: false, status: 409, error: '退款请求标识已用于其他商品，请刷新' };
  const existing = state.refundOrders.find(row => row.orderId === order.id && !['rejected', 'refunded'].includes(row.status));
  if (existing) return input.items === undefined || sameSelection(existing) ? { ok: true, refundOrder: existing, idempotent: true } : { ok: false, status: 409, error: '本订单已有处理中售后，请处理完成后再申请其他商品' };

  if (!["paid", "completed"].includes(order.status)) return { ok: false, status: 400, error: "当前订单状态不允许退款" };

  let selection;
  try { selection = refundItems.quote(state, order, input.items); }
  catch (error) { return { ok: false, status: 400, error: error.message }; }
  const now = new Date().toISOString();
  const refundOrder = {
    id: nextId("rf"),
    orderId: order.id,
    userId,
    refundCashAmount: selection.refundCashAmount,
    refundPointAmount: selection.refundPointAmount,
    refundDeliveryFee: selection.refundDeliveryFee,
    items: selection.items,
    partial: !selection.full,
    previousOrderStatus: order.status,
    stockRestoreEligible: !order.stationReceivedAt && !(state.stationOrders || []).some(row => row.orderId === order.id && row.receivedAt)
      && ['not_started', 'pending_ship', 'pending_pickup'].includes(order.fulfillmentStatus),
    status: "pending_review",
    reason,
    idempotencyKey: input.idempotencyKey || `refund:${order.id}:${nextId('request')}`,
    createdAt: now,
    updatedAt: now
  };

  const previousStatus = order.status;
  if (selection.allocation) order.refundAllocation ||= selection.allocation;
  if (!refundItems.remainingItems({ ...state, refundOrders: [...state.refundOrders, refundOrder] }, order).length) order.status = "refunding";
  order.refundVersion = (order.refundVersion || 0) + 1;
  const station = (state.stationOrders || []).find(row => row.orderId === order.id);
  if (station?.receivedAt && order.fulfillmentStatus === 'pending_pickup' && refundOrder.partial) {
    station.stationStatus = 'exception'; station.exceptionRemark = '部分商品申请退货，请核对剩余商品和包裹后重新收货'; station.exceptionType = 'partial_refund'; order.stationStatus = 'exception';
  }
  logOrderStatus(state, order, {
    fromStatus: previousStatus,
    toStatus: order.status,
    fromFulfillmentStatus: order.fulfillmentStatus,
    toFulfillmentStatus: order.fulfillmentStatus,
    reason: "用户提交退款申请"
  });
  refundRepository.add(state, refundOrder);
  ticketRepository.createLinked(state, {
    userId,
    type: "customer_service",
    subject: `退款跟进 ${order.id}`,
    content: `用户提交退款申请，退款单 ${refundOrder.id}，原因：${reason || "未填写"}`,
    contactName: user.nickname || "",
    contactPhone: user.phone || "",
    linkedType: "refund",
    linkedId: refundOrder.id,
    priority: order.fulfillmentStatus === "shipping" ? "high" : "normal"
  });
  saveState();
  return { ok: true, refundOrder };
}

function approveRefund(state, refundId, options = {}) {
  const refundOrder = refundRepository.findById(state, refundId);
  if (!refundOrder) return { ok: false, status: 404, error: "退款单不存在" };
  if (refundOrder.status === "refunded") {
    return {
      ok: true,
      refundOrder,
      order: orderRepository.findById(state, refundOrder.orderId),
      idempotent: true
    };
  }
  if (refundOrder.status !== "pending_review") return { ok: false, status: 400, error: "退款单状态不允许审批" };
  if (refundOrder.refundCashAmount > 0 && !mockOperationsEnabled() && !options.providerConfirmed) {
    return { ok: false, status: 503, error: "生产环境尚未配置真实退款通道，不能用模拟退款入账" };
  }

  const order = orderRepository.findById(state, refundOrder.orderId);
  const user = userRepository.findById(state, refundOrder.userId);
  if (!order || !user) {
    createException(state, {
      type: "refund_data_missing",
      bizNo: refundOrder.id,
      action: "人工核对退款单关联订单和用户",
      payload: { refundId, orderId: refundOrder.orderId, userId: refundOrder.userId }
    });
    return { ok: false, status: 400, error: "退款关联数据缺失" };
  }

  const now = new Date().toISOString();
  refundOrder.status = "refunded";
  const station = (state.stationOrders || []).find(item => item.orderId === order.id);
  if (station?.receivedAt) order.stationReceivedAt = station.receivedAt;
  refundOrder.updatedAt = now;
  const previousStatus = order.status;
  const fullyRefunded = refundItems.allRefunded(state, order);
  order.status = fullyRefunded ? 'refunded' : order.status === 'refunding' ? refundOrder.previousOrderStatus || (order.completedAt ? 'completed' : 'paid') : order.status;
  const giftDays = refundItems.itemsFor(order, refundOrder).reduce((n, item) => n + item.quantity * Number(order.items.find(row => row.productId === item.productId)?.productSnapshot?.membershipGiftDays || 0), 0);
  if (fullyRefunded) revokeMembership(state, order);
  else if (Number.isSafeInteger(giftDays) && giftDays > 0) revokeMembership(state, order, Date.now(), { days: giftDays, refundId: refundOrder.id });
  if (fullyRefunded) {
    if (station) station.stationStatus = "refunded";
    if (order.fulfillmentType === "pickup") order.stationStatus = "refunded";
    ticketRepository.resolveLinked(state, "station_exception", order.id, "已退款；实物按退货验收工单处理", "system");
  }
  order.refundVersion = (order.refundVersion || 0) + 1;
  restoreRefundableStock(state, order, refundOrder, now);
  if (!shouldRestoreStock(order, refundOrder)) {
    ticketRepository.createLinked(state, {
      userId: user.id, type: "customer_service", linkedType: "refund_return", linkedId: refundOrder.id,
      subject: `退款商品去向核对 ${order.id}`,
      content: `退款单 ${refundOrder.id} 已完成账务处理，商品已出库或已交付，未自动增加可售库存。请核对是否退回、验收质量后由库存人员处理回库或损耗，并记录处理凭据。`,
      priority: "high", contactName: user.nickname || "", contactPhone: user.phone || ""
    });
  }
  logOrderStatus(state, order, {
    fromStatus: previousStatus,
    toStatus: order.status,
    fromFulfillmentStatus: order.fulfillmentStatus,
    toFulfillmentStatus: order.fulfillmentStatus,
    operatorType: "admin",
    reason: fullyRefunded ? "财务审批退款通过" : "所选商品退款完成，其余商品继续履约"
  });

  if (refundOrder.refundPointAmount > 0 && !state.pointLedger.some(entry => entry.idempotencyKey === `refund:${refundOrder.id}:points`)) {
    user.points += refundOrder.refundPointAmount;
    ledgerRepository.addPointEntry(state, {
      id: nextId("pt"),
      userId: user.id,
      changeType: "refund_return",
      direction: "in",
      points: refundOrder.refundPointAmount,
      balanceAfter: user.points,
      bizNo: refundOrder.id,
      idempotencyKey: `refund:${refundOrder.id}:points`,
      createdAt: now
    });
  }

  if (refundOrder.refundCashAmount > 0 && !state.paymentLedger.some(entry => entry.idempotencyKey === `refund:${refundOrder.id}:cash`)) {
    ledgerRepository.addPaymentEntry(state, {
      id: nextId("pay"),
      orderId: order.id,
      userId: user.id,
      direction: "out",
      amount: refundOrder.refundCashAmount,
      channel: productionLike() ? "provider_refund" : "mock_refund",
      status: "refunded",
      idempotencyKey: `refund:${refundOrder.id}:cash`,
      createdAt: now
    });
  }
  ticketRepository.resolveLinked(state, "refund", refundOrder.id, shouldRestoreStock(order, refundOrder) ? "退款审批已通过，账务及未出库库存回补已处理" : "退款账务已处理，已出库商品另有工单跟进去向，尚未自动回库", "system");

  saveState();
  return { ok: true, refundOrder, order };
}

function restoreRefundableStock(state, order, refundOrder, now) {
  if (!shouldRestoreStock(order, refundOrder)) return [];
  const entries = [];
  for (const item of refundItems.itemsFor(order, refundOrder)) {
    // The reason is already persisted by all store drivers, including SQLite.
    const stockReason = `退款未履约回补 ${order.id} / ${refundOrder.id}`;
    if ((state.inventoryLedger || []).some(entry => entry.productId === item.productId && entry.changeType === "refund_restore" && entry.reason === stockReason)) continue;
    const product = productRepository.findById(state, item.productId);
    const quantity = Math.max(1, Number(item.quantity || 1));
    if (!product) {
      createException(state, {
        type: "refund_stock_restore_missing_product",
        bizNo: refundOrder.id,
        action: "人工核对退款库存回补商品",
        payload: {
          refundId: refundOrder.id,
          orderId: order.id,
          productId: item.productId,
          quantity,
          compensationIdempotencyKey: `refund:${refundOrder.id}:stock:${item.productId}`
        }
      });
      continue;
    }
    const stockBefore = Number(product.stock || 0);
    productRepository.incrementStock(product, quantity);
    entries.push(inventoryRepository.addEntry(state, {
      product,
      changeType: "refund_restore",
      quantityDelta: quantity,
      stockBefore,
      stockAfter: Number(product.stock || 0),
      reason: stockReason,
      operatorRoleId: "system",
      createdAt: now
    }));
  }
  return entries;
}

function shouldRestoreStock(order, refund) {
  if (typeof refund?.stockRestoreEligible === 'boolean') return refund.stockRestoreEligible;
  return !order.stationReceivedAt && ["not_started", "pending_pickup", "pending_ship"].includes(order.fulfillmentStatus);
}

module.exports = {
  createRefundRequest,
  approveRefund,
  settleProviderRefund(state, refundId) {
    const refundOrder = refundRepository.findById(state, refundId);
    if (refundOrder && !["pending_review", "refunded"].includes(refundOrder.status)) refundOrder.status = "pending_review";
    return approveRefund(state, refundId, { providerConfirmed: true });
  }
};
