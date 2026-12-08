process.env.TGG_STORE_MODE = 'memory';
process.env.TGG_TEST_BYPASS_ENABLED = '1';
const test = require('node:test'), assert = require('node:assert/strict');
const { createSeed } = require('../../src/data/seed');
const admin = require('../../src/services/admin-service');
const { createOrder } = require('../../src/domain/rules');
const { submitOrder } = require('../../src/services/order-service');
const { purchasedQuantity } = require('../../src/domain/product-purchase-limit');
const { createRefundRequest, approveRefund } = require('../../src/domain/refund-rules');
const { saveSQLiteState, loadSQLiteState } = require('../../src/data/sqlite-store');
function fixture(limit = 3) {
  const state = createSeed(); state.orders = []; state.refundOrders = [];
  const product = { ...state.products.find(p => p.id === 'p_apple'), id: 'p_quota_test' }, user = state.users.find(u => u.id === 'u_1001');
  state.products.push(product);
  Object.assign(product, { purchaseLimit: limit, pointsPrice: 1, stock: 100, cashPrice: 1, purePointsOnly: false });
  user.points = 10000; user.memberUntil = new Date(Date.now() + 86400000).toISOString();
  const actor = { role: { id: 'test', permissions: ['*'] } };
  const payload = (quantity, extra = {}) => ({ paymentMode: 'pure_points', items: [{ productId: product.id, quantity }], ...extra });
  const buy = (quantity, extra) => createOrder(state, user.id, payload(quantity, extra));
  return { state, product, user, actor, payload, buy };
}

test('admin can set, change and disable a listed or sold-out product limit with audit and optimistic revision', () => {
  const h = fixture(0); h.product.stock = 0;
  const update = (limit, extra = {}) => admin.updateProduct(h.state, h.product.id, { purchaseLimit: limit, expectedRevision: h.product.revision || 0, reason: '配置限购', ...extra }, h.actor);
  assert.equal(update(2).ok, true); assert.equal(h.product.status, 'on'); assert.equal(h.product.purchaseLimit, 2);
  assert.equal(h.state.adminOperationLogs[0].action, 'product.purchase_limit');
  assert.equal(h.state.adminOperationLogs[0].before.purchaseLimit, 0);
  assert.equal(h.state.adminOperationLogs[0].after.purchaseLimit, 2);
  assert.equal(update(5).ok, true); assert.equal(update(0).ok, true);
  const before = JSON.stringify(h.state);
  assert.equal(update(1, { expectedRevision: 0 }).status, 409);
  assert.equal(admin.updateProduct(h.state, h.product.id, { purchaseLimit: 1, reason: '缺少版本' }, h.actor).status, 409);
  assert.equal(JSON.stringify(h.state), before);
});

test('limit input validation and product permissions cannot be bypassed by PATCH', () => {
  const h = fixture(); const before = JSON.stringify(h.state);
  for (const purchaseLimit of [-1, 1.2, '2', null, true, NaN, Infinity, 100000001]) {
    const r = admin.updateProduct(h.state, h.product.id, { purchaseLimit, expectedRevision: 0, reason: '非法值' }, h.actor);
    assert.equal(r.status, 400); assert.match(r.error, /限购/);
  }
  assert.equal(admin.updateProduct(h.state, h.product.id, { purchaseLimit: 2, expectedRevision: 0, reason: '越权' }, { role: { permissions: ['stock:write'] } }).status, 403);
  assert.equal(JSON.stringify(h.state), before);
  h.product.purePointsOnly = true;
  assert.equal(admin.updateProduct(h.state, h.product.id, { purchaseLimit: 2, expectedRevision: 0, reason: '纯积分越权' }, { role: { permissions: ['product:write'] } }).status, 403);
  assert.equal(admin.createProduct(h.state, { name: '新商品', purchaseLimit: 1.5, reason: '无效限购' }, h.actor).status, 400);
  assert.equal(admin.createProduct(h.state, { name: '新商品', purchaseLimit: 2, reason: '新建' }, h.actor).product.purchaseLimit, 2);
});

test('cash, points and mixed orders share quota, pending payments reserve it, rejection is atomic', () => {
  const h = fixture();
  assert.equal(h.buy(1, { paymentMode: 'cash' }).ok, true);
  assert.equal(h.buy(1).ok, true);
  h.user.points = 0;
  assert.equal(h.buy(1, { paymentMode: 'points_plus_cash' }).ok, true);
  const before = JSON.stringify(h.state);
  const result = h.buy(1, { paymentMode: 'cash' });
  assert.equal(result.status, 409); assert.match(result.error, /每人累计限购 3 件.*已购及待付款 3 件.*还可购买 0 件/);
  assert.equal(JSON.stringify(h.state), before);
  assert.equal(purchasedQuantity(h.state, h.user.id, h.product.id), 3);
  assert.equal(createOrder(h.state, 'u_1002', h.payload(1)).ok, true, 'separate users have separate quotas');
});

test('historical orders count, cancelled/closed/refunded orders release quota and changed limits apply immediately', () => {
  for (const status of ['pending_payment', 'paid', 'completed', 'refunding']) {
    const h = fixture(1), order = h.buy(1).order; order.status = status;
    assert.equal(h.buy(1).status, 409, status);
    for (const released of ['cancelled', 'closed', 'refunded']) {
      order.status = released; assert.equal(purchasedQuantity(h.state, h.user.id, h.product.id), 0);
    }
  }
  const h = fixture(0); assert.equal(h.buy(4).ok, true);
  h.product.purchaseLimit = 2; assert.equal(h.buy(1).status, 409);
  h.product.purchaseLimit = 5; assert.equal(h.buy(1).ok, true);
  h.product.purchaseLimit = 0; assert.equal(h.buy(1).ok, true);
  delete h.product.purchaseLimit; assert.equal(h.buy(1).ok, true);
});

test('partial refund restores only the selected quantity after settlement, including historical whole-order refunds', () => {
  const h = fixture(3), order = h.buy(3).order;
  const request = createRefundRequest(h.state, h.user.id, order.id, '退一件', { items: [{ productId: h.product.id, quantity: 1 }], idempotencyKey: 'quota-refund-1' });
  assert.equal(request.ok, true, request.error);
  assert.equal(h.buy(1).status, 409);
  assert.equal(approveRefund(h.state, request.refundOrder.id).ok, true);
  assert.equal(purchasedQuantity(h.state, h.user.id, h.product.id), 2);
  assert.equal(h.buy(1).ok, true); assert.equal(h.buy(1).status, 409);
  assert.equal(approveRefund(h.state, request.refundOrder.id).idempotent, true);
  assert.equal(purchasedQuantity(h.state, h.user.id, h.product.id), 3);
  const legacy = fixture(2), legacyOrder = legacy.buy(2).order;
  legacy.state.refundOrders.push({ id: 'old-refund', orderId: legacyOrder.id, status: 'refunded' });
  assert.equal(purchasedQuantity(legacy.state, legacy.user.id, legacy.product.id), 0);
});

test('idempotent retries and concurrent order submissions do not consume quota twice or bypass it', async () => {
  const h = fixture(1), payload = h.payload(1, { idempotencyKey: 'quota-order-1' });
  const first = await submitOrder(h.state, h.user.id, payload);
  assert.equal(first.ok, true); const before = JSON.stringify(h.state);
  assert.equal((await submitOrder(h.state, h.user.id, payload)).order.id, first.order.id);
  assert.equal(JSON.stringify(h.state), before);
  const concurrent = fixture(1);
  const results = await Promise.all([1, 2].map(n => submitOrder(concurrent.state, concurrent.user.id, concurrent.payload(1, { idempotencyKey: 'concurrent-' + n }))));
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(concurrent.state.orders.length, 1); assert.equal(concurrent.product.stock, 99);
});

test('invalid stored limits fail closed and multi-product rejection never deducts another item', () => {
  const h = fixture(); h.product.purchaseLimit = 'broken';
  const before = JSON.stringify(h.state);
  const result = createOrder(h.state, h.user.id, { items: [{ productId: 'p_banana', quantity: 1 }, { productId: h.product.id, quantity: 1 }] });
  assert.match(result.error, /限购配置异常/); assert.equal(JSON.stringify(h.state), before);
});

test('product limit, occupied quantities and partial refunds survive SQLite reload', () => {
  const h = fixture(3), order = h.buy(3).order;
  const refund = createRefundRequest(h.state, h.user.id, order.id, '退款', { items: [{ productId: h.product.id, quantity: 1 }], idempotencyKey: 'persist-quota-refund' });
  assert.equal(refund.ok, true, refund.error);
  const approved = approveRefund(h.state, refund.refundOrder.id);
  assert.equal(approved.ok, true, approved.error);
  assert.equal(refund.refundOrder.status, 'refunded');
  saveSQLiteState(h.state, ':memory:'); const restored = loadSQLiteState(':memory:');
  assert.equal(restored.products.find(p => p.id === h.product.id).purchaseLimit, 3);
  assert.equal(purchasedQuantity(restored, h.user.id, h.product.id), 2);
  assert.equal(createOrder(restored, h.user.id, h.payload(2)).status, 409);
  assert.equal(createOrder(restored, h.user.id, h.payload(1)).ok, true);
});

test('HTTP limit configuration requires admin permission and checkout returns actionable quota rejection', async () => {
  const h = fixture(0), { issueToken } = require('../../src/domain/auth');
  const { handleAdminRoutes } = require('../../src/routes/admin-routes');
  async function patch(role) {
    const headers = {}; let response, reads = 0;
    if (role) {
      const token = issueToken({ type: 'admin', roleId: role });
      const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
      h.state.authSessions.push({ subjectType: 'admin', subjectId: role, tokenId: payload.tokenId, expiresAt: new Date(payload.exp * 1000).toISOString() });
      headers.authorization = 'Bearer ' + token;
    }
    await handleAdminRoutes({ state: h.state, req: { method: 'PATCH', headers }, url: new URL('https://test/api/admin/products/' + h.product.id),
      readBody: async () => { reads++; return { purchaseLimit: 1, expectedRevision: 0, reason: '接口限购设置' }; },
      send: (_, status, body) => { response = { status, body }; } });
    return { ...response, reads };
  }
  assert.equal((await patch(null)).status, 401);
  const denied = await patch('customer_service'); assert.equal(denied.status, 403); assert.equal(denied.reads, 0);
  const saved = await patch('super_admin'); assert.equal(saved.status, 200); assert.equal(saved.body.purchaseLimit, 1);
  assert.equal(h.buy(1).ok, true); const before = JSON.stringify(h.state); let response;
  await require('../../src/routes/order-routes').handleOrderRoutes({ state: h.state, user: h.user, req: { method: 'POST' },
    url: new URL('https://test/api/orders'), readBody: async () => h.payload(1), send: (_, status, body) => { response = { status, body }; } });
  assert.equal(response.status, 409); assert.match(response.body.error, /还可购买 0 件/);
  assert.equal(JSON.stringify(h.state), before);
});
