process.env.TGG_STORE_MODE = 'memory';
process.env.TGG_TEST_BYPASS_ENABLED = '1';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { createSeed } = require('../../src/data/seed');
const { createOrder, payOrder } = require('../../src/domain/rules');
const { createRefundRequest, approveRefund } = require('../../src/domain/refund-rules');
const itemRefunds = require('../../src/domain/refund-items');
const returns = require('../../src/services/refund-return-service');
const station = require('../../src/services/station-service');
const fulfillment = require('../../src/domain/fulfillment-rules');
const provider = require('../../src/services/refund-service');
const { saveSQLiteState, loadSQLiteState } = require('../../src/data/sqlite-store');
function setup(mode = 'pure_points', extra = {}) {
  const state = createSeed(), user = state.users.find(row => row.id === 'u_1001');
  user.memberUntil = new Date(Date.now() + 86400000 * 30).toISOString(); user.points = mode === 'points_plus_cash' ? 37 : 100000;
  const a = state.products.find(row => row.id === 'p_apple'), b = state.products.find(row => row.id === 'p_banana');
  Object.assign(a, { supportsPoints: true, supportsCash: true, pointsPrice: 33, cashPrice: 12.35, purePointsOnly: false, stock: 100 });
  Object.assign(b, { supportsPoints: true, supportsCash: true, pointsPrice: 67, cashPrice: 9.01, purePointsOnly: false, stock: 100 });
  const created = createOrder(state, user.id, { paymentMode: mode, items: [{ productId: a.id, quantity: 3 }, { productId: b.id, quantity: 2 }], ...extra });
  assert.equal(created.ok, true, created.error); const order = created.order;
  if (order.status === 'pending_payment') assert.equal(payOrder(state, order.id).ok, true);
  const request = (items, key = 'items:' + Math.random().toString(36).slice(2)) => createRefundRequest(state, user.id, order.id, '商品质量问题', { items, idempotencyKey: key });
  return { state, user, order, a, b, request };
}

for (const mode of ['pure_points', 'cash', 'points_plus_cash']) {
  test(`${mode} refunds original item quantities sequentially without repricing or exceeding original payment`, () => {
    const h = setup(mode), pointsAfterBuy = h.user.points;
    const original = { cash: h.order.cashAmount, points: h.order.pointAmount };
    const payments = [];
    for (const [id, count] of [[h.a.id, 1], [h.b.id, 1], [h.a.id, 2], [h.b.id, 1]]) {
      const quote = itemRefunds.quote(h.state, h.order, [{ productId: id, quantity: count }]);
      // Current product edits must never change historical refunds.
      h.a.cashPrice = 999; h.a.pointsPrice = 999;
      const result = h.request([{ productId: id, quantity: count }]); assert.equal(result.ok, true, result.error);
      const r = result.refundOrder;
      assert.equal(r.refundCashAmount, quote.refundCashAmount); assert.equal(r.refundPointAmount, quote.refundPointAmount);
      assert.equal(approveRefund(h.state, r.id).ok, true);
      assert.equal(approveRefund(h.state, r.id).idempotent, true);
      payments.push(r);
      if (payments.length < 4) assert.equal(h.order.status, 'paid');
    }
    assert.equal(h.order.status, 'refunded');
    assert.equal(payments.reduce((sum, r) => sum + Math.round(r.refundCashAmount * 100), 0), Math.round(original.cash * 100));
    assert.equal(payments.reduce((sum, r) => sum + r.refundPointAmount, 0), original.points);
    assert.equal(h.user.points, pointsAfterBuy + original.points);
    assert.equal(h.a.stock, 100); assert.equal(h.b.stock, 100);
    const before = JSON.stringify(h.state);
    assert.equal(h.request([{ productId: h.a.id, quantity: 1 }]).ok, false);
    assert.equal(JSON.stringify(h.state), before);
  });
}

test('invalid selections, conflicting requests and idempotency conflicts do not change quantities or balances', () => {
  const h = setup();
  for (const items of [[], null, [{ productId: 'foreign', quantity: 1 }], [{ productId: h.a.id, quantity: 4 }],
    ...[0, -1, 0.5, '1', null].map(quantity => [{ productId: h.a.id, quantity }]), [{ productId: h.a.id, quantity: 1 }, { productId: h.a.id, quantity: 1 }]]) {
    const before = JSON.stringify(h.state); assert.equal(h.request(items).ok, false); assert.equal(JSON.stringify(h.state), before);
  }
  const first = h.request([{ productId: h.a.id, quantity: 1 }], 'same-request-key');
  const replay = h.request([{ productId: h.a.id, quantity: 1 }], 'same-request-key');
  assert.equal(replay.idempotent, true); assert.equal(replay.refundOrder.id, first.refundOrder.id);
  assert.equal(h.request([{ productId: h.b.id, quantity: 1 }], 'same-request-key').status, 409);
  assert.equal(h.request([{ productId: h.b.id, quantity: 1 }]).status, 409);
  approveRefund(h.state, first.refundOrder.id);
  assert.equal(h.request([{ productId: h.a.id, quantity: 1 }], 'same-request-key').idempotent, true);
  assert.equal(itemRefunds.summary(h.state, h.order).items.find(row => row.productId === h.a.id).refundableQuantity, 2);
});

test('partial returns keep freight; the last pre-dispatch return refunds it exactly once', () => {
  const h = setup('cash');
  h.order.fulfillmentType = 'delivery'; h.order.fulfillmentStatus = 'pending_ship';
  h.order.deliveryFee = 5; h.order.cashAmount += 5;
  const r1 = h.request([{ productId: h.a.id, quantity: 3 }]).refundOrder;
  assert.equal(r1.refundDeliveryFee, 0); approveRefund(h.state, r1.id);
  const r2 = h.request([{ productId: h.b.id, quantity: 2 }]).refundOrder;
  assert.equal(r2.refundDeliveryFee, 5); approveRefund(h.state, r2.id);
  assert.equal(Math.round((r1.refundCashAmount + r2.refundCashAmount) * 100), Math.round(h.order.cashAmount * 100));
  const shipped = setup('cash');
  shipped.order.fulfillmentStatus = 'delivered'; shipped.order.status = 'completed'; shipped.order.deliveryFee = 5; shipped.order.cashAmount += 5;
  approveRefund(shipped.state, shipped.request([{ productId: shipped.a.id, quantity: 3 }]).refundOrder.id);
  const last = shipped.request([{ productId: shipped.b.id, quantity: 2 }]).refundOrder;
  assert.equal(last.refundDeliveryFee, 0);
});

test('remaining goods can be dispatched while selected goods await refund, and only selected warehouse quantities are restored', () => {
  const h = setup(); h.order.fulfillmentType = 'delivery'; h.order.fulfillmentStatus = 'pending_ship';
  const r = h.request([{ productId: h.a.id, quantity: 1 }]).refundOrder;
  assert.equal(h.order.status, 'paid');
  assert.equal(itemRefunds.remainingItems(h.state, h.order).find(row => row.productId === h.a.id).quantity, 2);
  const staff = h.state.deliveryStaff.find(row => row.enabled && h.state.deliveryTeams.some(team => team.id === row.teamId && team.enabled));
  assert.equal(fulfillment.shipOrder(h.state, h.order.id, staff.id).ok, true);
  approveRefund(h.state, r.id);
  assert.equal(h.a.stock, 98); assert.equal(h.b.stock, 98);
  assert.equal(h.order.fulfillmentStatus, 'shipping'); assert.equal(h.order.status, 'paid');
  assert.equal(returns.listReturns(h.state).length, 0, 'selected goods were never shipped');
});

test('received partial returns expose only selected items and never clear remaining pickup packages', async () => {
  const h = setup(); h.order.fulfillmentStatus = 'picked_up'; h.order.status = 'completed';
  h.state.stationOrders = [{ orderId: h.order.id, siteId: h.order.pickupSiteId, stationStatus: 'picked_up', shelfCode: 'S-001', receivedAt: new Date().toISOString() }];
  const r = h.request([{ productId: h.a.id, quantity: 1 }]).refundOrder; approveRefund(h.state, r.id);
  const ticket = returns.listReturns(h.state).find(row => row.refundId === r.id);
  assert.equal(ticket.items.length, 1); assert.equal(ticket.items[0].quantity, 1); assert.equal(h.a.stock, 97);
  const actor = { role: { id: 'stock' } };
  assert.equal((await returns.resolveReturn(h.state, r.id, { disposition: 'partial', reason: '验收', items: [{ productId: h.a.id, restockQuantity: 2 }] }, actor)).status, 400);
  const input = { disposition: 'restock', reason: '实际收回一件并验收合格' };
  assert.equal((await returns.resolveReturn(h.state, r.id, input, actor)).ok, true);
  assert.equal((await returns.resolveReturn(h.state, r.id, input, actor)).idempotent, true);
  assert.equal(h.a.stock, 98); assert.equal(h.b.stock, 98); assert.equal(h.order.status, 'completed');
  assert.equal(h.state.stationOrders[0].shelfCode, 'S-001'); assert.equal(h.state.stationOrders[0].stationStatus, 'picked_up');
});

test('station receipt checks remaining quantities and invalidates a pickup preview after a partial refund', () => {
  const h = setup();
  h.state.stationOrders = [{ orderId: h.order.id, siteId: h.order.pickupSiteId, stationStatus: 'ready', shelfCode: 'S-001', receivedAt: new Date().toISOString() }];
  const version = require('../../src/domain/station-storage').pickupVersion(h.order, h.state.stationOrders[0]);
  const r = h.request([{ productId: h.a.id, quantity: 1 }]).refundOrder;
  assert.equal(h.state.stationOrders[0].stationStatus, 'exception');
  assert.notEqual(require('../../src/domain/station-storage').pickupVersion(h.order, h.state.stationOrders[0]), version);
  const view = station.safeOrder(h.order, h.state.stationOrders[0], h.state);
  assert.equal(view.items.find(row => row.productId === h.a.id).quantity, 2); assert.equal(view.itemCount, 4);
  approveRefund(h.state, r.id); assert.equal(h.a.stock, 97, 'arrived goods need inspection');
});

test('SQLite restart retains refund selections, price allocation and exact idempotent inventory recovery', () => {
  const h = setup('points_plus_cash');
  const r = h.request([{ productId: h.a.id, quantity: 1 }], 'sqlite-item-refund').refundOrder;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgg-item-refund-')), file = path.join(dir, 'state.sqlite');
  saveSQLiteState(h.state, file); const loaded = loadSQLiteState(file);
  const persisted = loaded.refundOrders.find(row => row.id === r.id), order = loaded.orders.find(row => row.id === h.order.id);
  assert.deepEqual(persisted.items, r.items); assert.deepEqual(order.refundAllocation, h.order.refundAllocation);
  assert.equal(persisted.stockRestoreEligible, true);
  assert.equal(approveRefund(loaded, r.id).ok, true); assert.equal(approveRefund(loaded, r.id).idempotent, true);
  const retry = createRefundRequest(loaded, h.user.id, order.id, '重试', { items: [{ productId: h.a.id, quantity: 1 }], idempotencyKey: 'sqlite-item-refund' });
  assert.equal(retry.idempotent, true); assert.equal(loaded.products.find(row => row.id === h.a.id).stock, 98);
});

test('legacy missing prices reject partial refunds without repricing but keep the full-refund compatibility path', () => {
  const h = setup(); for (const item of h.order.items) delete item.productSnapshot;
  const before = JSON.stringify(h.state);
  assert.equal(h.request([{ productId: h.a.id, quantity: 1 }]).ok, false); assert.equal(JSON.stringify(h.state), before);
  const full = createRefundRequest(h.state, h.user.id, h.order.id, '历史订单整单退款');
  assert.equal(full.ok, true); assert.equal(full.refundOrder.refundPointAmount, h.order.pointAmount);
});

test('LFWin submits only the item amount, settles once, and never guesses between two refunds on one payment', async () => {
  const h = setup('cash');
  const payment = h.state.paymentLedger.find(row => row.orderId === h.order.id && row.direction === 'in');
  payment.metadata = { lfwin: { providerOrderNo: 'original-provider-order' } };
  const r1 = h.request([{ productId: h.a.id, quantity: 1 }]).refundOrder;
  const client = { isConfigured: () => true, verifyNotification: () => true,
    refundPayment: async input => { assert.equal(input.amount, 12.35); return { status: '10000' }; } };
  assert.equal(provider.prepareRefundApproval(h.state, r1.id).ok, true);
  assert.equal((await provider.submitRefund(h.state, r1.id, {}, client)).ok, true);
  const body = { mch_refund_no: r1.merchantRefundNo, orderid: 'original-provider-order', refundmoney: '12.35', status: '1' };
  assert.equal(provider.handleRefundNotification(h.state, body, client).ok, true);
  assert.equal(provider.handleRefundNotification(h.state, body, client).idempotent, true);
  assert.equal(h.order.status, 'paid');
  const r2 = h.request([{ productId: h.a.id, quantity: 1 }]).refundOrder;
  assert.equal(provider.prepareRefundApproval(h.state, r2.id).ok, true);
  assert.equal(provider.handleRefundNotification(h.state, { mch_orderid: payment.payNo, refundmoney: '12.35', status: '1' }, client).ok, false);
  assert.equal(r2.status, 'approved');
});

test('partial gift returns revoke only the returned membership days and keep later renewals intact', () => {
  const h = setup('cash'), membership = require('../../src/domain/product-membership');
  h.order.items[0].productSnapshot.membershipGiftDays = 10;
  h.order.items[1].productSnapshot.membershipGiftDays = 20;
  h.order.membershipGiftDays = 70;
  const previousEnd = Date.parse(h.user.memberUntil);
  membership.grantMembership(h.state, h.order);
  const giftEnd = Date.parse(h.user.memberUntil);
  assert.equal(giftEnd - previousEnd, 70 * 86400000);
  const r = h.request([{ productId: h.a.id, quantity: 1 }]).refundOrder;
  approveRefund(h.state, r.id); approveRefund(h.state, r.id);
  assert.equal(Date.parse(h.user.memberUntil), giftEnd - 10 * 86400000);
  assert.equal(h.order.membershipGift.refundedDays, 10);
  assert.equal(h.order.membershipGift.revokedAt, undefined);
  const rest = h.request([{ productId: h.a.id, quantity: 2 }, { productId: h.b.id, quantity: 2 }]).refundOrder;
  approveRefund(h.state, rest.id);
  assert.equal(Date.parse(h.user.memberUntil), previousEnd);
  assert.ok(h.order.membershipGift.revokedAt);
});

test('owned HTTP preview, partial application, secondary approval and detail all agree on the same quantities', async () => {
  const h = setup(), { handleOrderRoutes } = require('../../src/routes/order-routes'), admin = require('../../src/services/admin-service');
  async function route(path, body, user = h.user) {
    let response;
    await handleOrderRoutes({ req: { method: body ? 'POST' : 'GET' }, url: new URL('https://test' + path), state: h.state, user,
      readBody: async () => body, send: (_, status, data) => { response = { status, data }; return true; } });
    return response;
  }
  const base = '/api/orders/' + h.order.id;
  const input = { items: [{ productId: h.a.id, quantity: 1 }], reason: '一件商品质量问题', idempotencyKey: 'http-partial-refund' };
  const before = JSON.stringify(h.state);
  assert.equal((await route(base + '/refund-preview', input, h.state.users[1])).status, 404);
  const preview = await route(base + '/refund-preview', input); assert.equal(preview.status, 200); assert.equal(JSON.stringify(h.state), before);
  const created = await route(base + '/refunds', input); assert.equal(created.status, 201); assert.equal(created.data.refundPointAmount, preview.data.refundPointAmount);
  assert.equal((await route(base + '/refunds', input)).data.id, created.data.id);
  const actor = { adminId: 'finance', role: { id: 'finance_admin', permissions: ['*'] } };
  const approval = admin.requestApproval(h.state, { action: 'refund.approve', targetType: 'refund', targetId: created.data.id, reason: '核对商品退货' }, actor);
  assert.equal(approval.ok, true); assert.equal(created.data.status, 'pending_review');
  const approved = admin.approveApprovalRequest(h.state, approval.approvalRequest.id, { adminId: 'auditor', role: { id: 'audit_ops', permissions: ['*'] } }, '复核通过');
  assert.equal(approved.ok, true);
  const detail = await route(base); assert.equal(detail.data.status, 'paid');
  assert.equal(detail.data.refunds[0].items[0].quantity, 1);
  assert.equal(detail.data.refundSummary.items.find(row => row.productId === h.a.id).refundableQuantity, 2);
  assert.equal(h.b.stock, 98);
});
