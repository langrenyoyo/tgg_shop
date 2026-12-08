const refundItems = require('./refund-items');

// Pending payment reserves quota just like stock. Only completed refunds
// release quantities; requesting/approving a refund does not release them.
function purchasedQuantity(state, userId, productId) {
  let used = 0;
  for (const order of state.orders || []) {
    if (order.userId !== userId || ['cancelled', 'closed', 'refunded'].includes(order.status)) continue;
    const ordered = (order.items || []).filter(item => item.productId === productId)
      .reduce((sum, item) => sum + Number(item.quantity || 0), 0);
    if (!ordered) continue;
    const returned = refundItems.quantities(state, order, true).get(productId) || 0;
    used += Math.max(0, ordered - returned);
  }
  return used;
}

function checkPurchaseLimit(state, userId, product, quantity) {
  const limit = product.purchaseLimit;
  // Missing means unlimited for historical products. Invalid persisted
  // configuration must fail closed instead of silently bypassing the limit.
  if (limit == null || limit === 0) return { ok: true };
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100000000) return { ok: false, status: 409, error: `${product.name} 限购配置异常，请联系客服` };
  const used = purchasedQuantity(state, userId, product.id);
  const remaining = Math.max(0, limit - used);
  if (quantity > remaining) return { ok: false, status: 409, error: `${product.name} 每人累计限购 ${limit} 件，已购及待付款 ${used} 件，还可购买 ${remaining} 件` };
  return { ok: true };
}

module.exports = { purchasedQuantity, checkPurchaseLimit };
