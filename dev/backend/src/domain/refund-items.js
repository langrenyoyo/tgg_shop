// All calculations use original order snapshots and integer cents/points.
const reserved = refund => refund.status !== 'rejected';
const refundsFor = (state, order) => (state.refundOrders || []).filter(row => row.orderId === order.id);
const itemsFor = (order, refund) => refund.items || order.items || [];
function quantities(state, order, settledOnly = false) {
  const counts = new Map();
  for (const refund of refundsFor(state, order).filter(row => settledOnly ? row.status === 'refunded' : reserved(row))) {
    for (const item of itemsFor(order, refund)) counts.set(item.productId, (counts.get(item.productId) || 0) + item.quantity);
  }
  return counts;
}
function remainingItems(state, order) {
  const used = quantities(state, order);
  return (order.items || []).map(item => ({ ...item, quantity: Math.max(0, item.quantity - (used.get(item.productId) || 0)) })).filter(item => item.quantity > 0);
}
function allRefunded(state, order) {
  const used = quantities(state, order, true);
  return order.items.length > 0 && order.items.every(item => (used.get(item.productId) || 0) >= item.quantity);
}
function allocate(total, weights) {
  if (!Number.isSafeInteger(total) || total < 0 || weights.some(w => !Number.isSafeInteger(w) || w < 0)) throw Error('订单金额数据异常，请联系客服核对');
  const sum = weights.reduce((n, w) => n + BigInt(w), 0n);
  if (!sum) { if (total) throw Error('缺少原订单价格快照，暂不能按商品退款，请联系客服'); return weights.map(() => 0); }
  const rows = weights.map((w, i) => ({ i, value: Number(BigInt(total) * BigInt(w) / sum), remainder: BigInt(total) * BigInt(w) % sum }));
  let left = total - rows.reduce((n, row) => n + row.value, 0);
  const ranked = [...rows].sort((a, b) => a.remainder === b.remainder ? a.i - b.i : a.remainder > b.remainder ? -1 : 1);
  for (let i = 0; i < left; i++) ranked[i].value++;
  return rows.map(row => row.value);
}
function allocation(order) {
  if (order.refundAllocation) return order.refundAllocation;
  const cashCents = Math.round(Number(order.cashAmount || 0) * 100), points = Number(order.pointAmount || 0);
  const feeCents = Math.round(Number(order.deliveryFee || 0) * 100);
  const weights = order.items.map(item => {
    const p = item.productSnapshot;
    const price = order.paymentMode === 'cash' ? p?.cashPrice : p?.pointsPrice;
    if (!p || typeof price !== 'number' || !Number.isFinite(price) || price < 0 || !Number.isSafeInteger(item.quantity) || item.quantity < 1) throw Error('缺少原订单价格快照，暂不能按商品退款，请联系客服');
    return (order.paymentMode === 'cash' ? Math.round(price * 100) : price) * item.quantity;
  });
  const sum = weights.reduce((n, w) => n + w, 0);
  if (order.membershipGiftDays > 0 && order.items.reduce((n, item) => n + Number(item.productSnapshot?.membershipGiftDays || 0) * item.quantity, 0) !== order.membershipGiftDays) throw Error('缺少原订单赠送会员明细，暂不能按商品退款，请联系客服');
  // Fail closed for historical snapshots that do not agree with the paid totals.
  if (order.paymentMode === 'cash' && sum !== cashCents - feeCents
    || order.paymentMode === 'pure_points' && (sum !== points || cashCents !== 0)
    || order.paymentMode === 'points_plus_cash' && Math.abs(sum - points - (cashCents - feeCents) / 10) > 0.001) throw Error('原订单价格与支付金额不一致，请联系客服核对退款');
  const cash = allocate(cashCents - feeCents, weights), point = allocate(points, weights);
  return order.items.map((item, i) => ({ productId: item.productId, quantity: item.quantity, cashCents: cash[i], points: point[i] }));
}
function portion(total, quantity, offset, count) {
  const at = n => Number(BigInt(total) * BigInt(n) / BigInt(quantity));
  return at(offset + count) - at(offset);
}
function quote(state, order, input) {
  const remaining = remainingItems(state, order);
  const requested = input === undefined ? remaining.map(item => ({ productId: item.productId, quantity: item.quantity })) : input;
  if (!Array.isArray(requested) || !requested.length || requested.length > order.items.length) throw Error('请选择需要退款的商品及数量');
  const seen = new Set(), used = quantities(state, order);
  const selected = requested.map(row => {
    const item = order.items.find(item => item.productId === row?.productId);
    if (!item || seen.has(row.productId) || !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || row.quantity > item.quantity - (used.get(item.productId) || 0)) throw Error('退款商品重复、数量无效或超过剩余可退数量');
    seen.add(row.productId);
    return { productId: item.productId, title: item.title || item.productSnapshot?.name || item.productId, quantity: row.quantity, quantityOffset: used.get(item.productId) || 0 };
  });
  const full = order.items.every(item => selected.some(row => row.productId === item.productId && row.quantity === item.quantity));
  let lines;
  try { lines = allocation(order); }
  catch (error) {
    if (!full || refundsFor(state, order).some(reserved)) throw error;
    return { items: selected, full: true, refundCashAmount: order.cashAmount || 0, refundPointAmount: order.pointAmount || 0, refundDeliveryFee: order.deliveryFee || 0 };
  }
  for (const row of selected) {
    const line = lines.find(item => item.productId === row.productId);
    row.refundCashAmount = portion(line.cashCents, line.quantity, row.quantityOffset, row.quantity) / 100;
    row.refundPointAmount = portion(line.points, line.quantity, row.quantityOffset, row.quantity);
  }
  const allSelected = order.items.every(item => selected.reduce((n, row) => n + (row.productId === item.productId ? row.quantity : 0), used.get(item.productId) || 0) === item.quantity);
  const previousFee = refundsFor(state, order).filter(reserved).reduce((n, row) => n + Math.round(Number(row.refundDeliveryFee || 0) * 100), 0);
  const notShipped = !order.stationReceivedAt && !(state.stationOrders || []).some(row => row.orderId === order.id && row.receivedAt)
    && ['not_started', 'pending_ship', 'pending_pickup'].includes(order.fulfillmentStatus);
  const feeCents = allSelected && (notShipped || full && input === undefined) ? Math.max(0, Math.round(Number(order.deliveryFee || 0) * 100) - previousFee) : 0;
  const cashCents = selected.reduce((n, row) => n + Math.round(row.refundCashAmount * 100), feeCents);
  const points = selected.reduce((n, row) => n + row.refundPointAmount, 0);
  const prior = refundsFor(state, order).filter(reserved);
  if (cashCents + prior.reduce((n, row) => n + Math.round(row.refundCashAmount * 100), 0) > Math.round((order.cashAmount || 0) * 100)
    || points + prior.reduce((n, row) => n + row.refundPointAmount, 0) > (order.pointAmount || 0)) throw Error('累计退款不能超过原订单实付金额');
  return { items: selected, full, allocation: lines, refundCashAmount: cashCents / 100, refundPointAmount: points, refundDeliveryFee: feeCents / 100 };
}
function summary(state, order) {
  const rows = refundsFor(state, order), used = quantities(state, order), done = quantities(state, order, true);
  let pricingError = '';
  try { allocation(order); } catch (error) { pricingError = error.message; }
  return { pricingError, hasPending: rows.some(row => !['refunded', 'rejected'].includes(row.status)),
    refundedCashAmount: rows.filter(row => row.status === 'refunded').reduce((n, row) => Math.round((n + row.refundCashAmount) * 100) / 100, 0),
    refundedPointAmount: rows.filter(row => row.status === 'refunded').reduce((n, row) => n + row.refundPointAmount, 0),
    items: order.items.map(item => ({ productId: item.productId, quantity: item.quantity,
      refundableQuantity: Math.max(0, item.quantity - (used.get(item.productId) || 0)), refundedQuantity: done.get(item.productId) || 0,
      refundingQuantity: Math.max(0, (used.get(item.productId) || 0) - (done.get(item.productId) || 0)) })) };
}
module.exports = { itemsFor, refundsFor, quantities, remainingItems, allRefunded, allocation, quote, summary };
