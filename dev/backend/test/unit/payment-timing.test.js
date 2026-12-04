process.env.TGG_STORE_MODE = 'memory';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { performance } = require('node:perf_hooks');
const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgg-payment-timing-route-'));
process.env.TGG_PAYMENT_TIMING_LOG_DIR = logDir;
const timing = require('../../src/services/payment-timing');
const { withPersistence, trackSave } = require('../../src/data/persistence-scope');
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { resolve, reject, promise }; };
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(setImmediate); };
const capture = () => { const rows = [], headers = {}; return { rows, res: { setHeader: (k, v) => { headers[k] = v; } }, headers, append: row => { rows.push(row); } }; };
const req = () => ({ method: 'POST', headers: { authorization: 'private-credential', 'x-request-id': 'untrusted-private-id' } });
const endpoint = new URL('https://test/api/payments/PAY1/lfwin?openid=private-openid');
test.after(async () => { await timing.flush(); fs.rmSync(logDir, { recursive: true, force: true }); });

test('each request records actual instrumented silver, database and LFWin stages without provider secrets or request content', async t => {
  const { createSeed } = require('../../src/data/seed');
  const { recordPhone } = require('../../src/services/phone-binding-service');
  const { expiryDate } = require('../../src/domain/pospal-membership');
  const { checkPurchaseEligibility } = require('../../src/services/purchase-eligibility-service');
  const { createLfwinClient, signPayload } = require('../../src/services/lfwin-payment-client');
  const store = require('../../src/data/store');
  let clock = 0; t.mock.method(performance, 'now', () => clock);
  const state = createSeed(), user = state.users[0];
  Object.assign(user, { status: 'active', memberUntil: new Date(Date.now() + 86400000).toISOString(), pospalUid: '90001', pospalNumber: 'card-1' });
  recordPhone(state, user, '13912345678');
  state.config.pospalIntegration.customerMappings = [{ tggUserId: user.id, pospalUid: user.pospalUid, number: user.pospalNumber, phone: user.phone, account: 'store' }];
  const client = { config: { baseUrl: 'https://test', appId: 'app', appKey: 'private-key', account: 'store' }, queryCustomers: async () => {
    clock += 100; return { result: { list: [{ uid: user.pospalUid, number: user.pospalNumber, tel: user.phone, expiryDate: expiryDate(user.memberUntil), enable: 1 }], hasMore: false } };
  } };
  const config = { baseUrl: 'https://lfwin.test', apiKey: 'private-api-key', signKey: 'private-sign-key', signType: 'MD5' };
  const lfwin = createLfwinClient({ config, request: async () => { clock += 250; return signPayload(config, { status: '10000', orderid: 'private-provider-order' }); } });
  const sink = capture();
  const returned = await timing.run(req(), sink.res, endpoint, async () => withPersistence(async () => {
    timing.bind({ orderId: 'TGG_known', payNo: 'PAY_known', phone: user.phone });
    assert.equal((await checkPurchaseEligibility(state, user.id, { client })).ok, true);
    await store.saveState();
    const result = await lfwin.createPayment({ method: 'wechat_mini', amount: 1, merchantOrderNo: 'PAY_known',
      notifyUrl: 'https://test/notify', appId: 'app', openId: 'private-openid' });
    timing.recordStatus(200); return result;
  }), sink);
  assert.equal(returned.orderid, 'private-provider-order');
  const row = sink.rows[0];
  assert.equal(row.components.pospal.elapsedMs, 100); assert.equal(row.components.lfwin.elapsedMs, 250);
  assert.equal(row.components.database.count, 1); assert.equal(row.stages.find(s => s.stage === 'database.save').driver, 'memory');
  assert.equal(row.totalMs, 350); assert.equal(row.status, 200); assert.equal(row.payNo, 'PAY_known');
  assert.equal(sink.headers['X-Payment-Trace-Id'], row.traceId);
  assert.equal(row.stages.find(s => s.stage === 'lfwin.request').operation, 'mini_pay');
  const serialized = JSON.stringify(row);
  for (const secret of ['private-', user.phone, user.id, 'authorization', 'openid=', 'untrusted-']) assert.equal(serialized.includes(secret), false);
});

test('concurrent requests stay isolated and overlapping saves are summarized without double counting', async t => {
  let clock = 0; t.mock.method(performance, 'now', () => clock);
  const first = deferred(), second = deferred(), a = capture(), b = capture();
  const pendingA = timing.run(req(), a.res, endpoint, async () => {
    timing.bind({ payNo: 'PAY_A' });
    const one = timing.measure('database.save', () => first.promise, { driver: 'pg', phone: 'private' });
    clock = 5;
    const two = timing.measure('database.save', () => second.promise, { driver: 'pg' });
    await Promise.all([one, two]); timing.recordStatus(200);
  }, a);
  const pendingB = timing.run(req(), b.res, endpoint, async () => {
    timing.bind({ payNo: 'PAY_B' });
    await timing.measure('lfwin.request', async () => {}, { path: '/payapi/pay/query_order' }); timing.recordStatus(409);
  }, b);
  await pendingB;
  clock = 10; first.resolve(); await settle(); clock = 15; second.resolve(); await pendingA;
  assert.equal(a.rows[0].payNo, 'PAY_A'); assert.equal(b.rows[0].payNo, 'PAY_B');
  assert.notEqual(a.rows[0].traceId, b.rows[0].traceId);
  assert.equal(a.rows[0].components.database.elapsedMs, 15);
  assert.equal(a.rows[0].stages.reduce((sum, s) => sum + s.durationMs, 0), 20);
  assert.equal(b.rows[0].components.database.count, 0); assert.equal(b.rows[0].outcome, 'rejected');
});

test('diagnostics preserve synchronous results, errors and provider business rejection without leaking exceptions', async () => {
  const { createLfwinClient } = require('../../src/services/lfwin-payment-client');
  const sink = capture(), failure = Object.assign(Error('private-error-payload'), { statusCode: 503 });
  await assert.rejects(timing.run(req(), sink.res, endpoint, async () => {
    assert.equal(timing.measureSync('lfwin.sign', () => 17), 17);
    assert.throws(() => timing.measureSync('lfwin.validate', () => { throw failure; }), error => error === failure);
    await timing.measure('pospal.customer_lookup', () => { throw failure; });
  }, sink), error => error === failure);
  assert.equal(sink.rows[0].status, 503); assert.equal(sink.rows[0].components.pospal.errors, 1);
  assert.equal(JSON.stringify(sink.rows).includes('private-error'), false);
  const rejected = capture();
  await timing.run(req(), rejected.res, endpoint, async () => {
    const client = createLfwinClient({ config: { apiKey: 'key', signKey: 'key', signType: 'MD5' }, request: async () => ({ status: '5000', message: 'private-provider-error' }) });
    await assert.rejects(client.queryPayment({ merchantOrderNo: 'PAY1' })); timing.recordStatus(503);
  }, rejected);
  assert.equal(rejected.rows[0].stages.find(s => s.stage === 'lfwin.request').outcome, 'ok', 'transport response arrived');
  assert.equal(rejected.rows[0].stages.find(s => s.stage === 'lfwin.validate').outcome, 'error', 'provider returned a business rejection');
  assert.equal(JSON.stringify(rejected.rows).includes('private-provider-error'), false);
});

test('trace finishes after legacy persistence drain; failed database saves override a staged success', async () => {
  const sink = capture(), pending = deferred();
  const result = timing.run(req(), sink.res, endpoint, () => withPersistence(() => {
    trackSave(timing.measure('database.save', () => pending.promise, { driver: 'pg' }));
    timing.recordStatus(200); return 'staged-response';
  }), sink);
  const checked = assert.rejects(result, /private-db-failure/);
  await settle(); assert.equal(sink.rows.length, 0);
  pending.reject(Error('private-db-failure')); await checked;
  assert.equal(sink.rows[0].status, 500); assert.equal(sink.rows[0].components.database.errors, 1);
  assert.equal(JSON.stringify(sink.rows).includes('private-db-failure'), false);
});

test('logging failures and unresolved log writes do not alter or delay payment outcomes', async () => {
  for (const sink of [{ append() { throw Error('disk full'); } }, { append: () => Promise.reject(Error('offline')) }, { append: () => new Promise(() => {}) }]) {
    const sentinel = { exact: true };
    assert.equal(await timing.run(req(), {}, endpoint, async () => { timing.recordStatus(200); return sentinel; }, sink), sentinel);
  }
  const sink = capture();
  await timing.run({ method: 'GET' }, sink.res, new URL('https://test/api/config'), async () => 'untraced', sink);
  assert.equal(sink.rows.length, 0);
});

test('rotating timing logs stay bounded, survive reload and filter dates in Beijing time', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tgg-payment-rotation-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const log = timing.createLog({ directory, maxBytes: 1500 });
  for (let n = 0; n < 20; n++) {
    const sink = capture(); await timing.run(req(), sink.res, endpoint, async () => { timing.bind({ payNo: 'PAY' + n }); timing.recordStatus(200); }, sink);
    const row = { ...sink.rows[0], totalMs: n, at: '2026-12-04T16:30:00Z' };
    assert.equal(await log.append(row), true);
  }
  const files = fs.readdirSync(directory); assert.equal(files.length, 3); assert.ok(files.every(name => fs.statSync(path.join(directory, name)).size <= 1500));
  const restored = timing.createLog({ directory });
  assert.equal((await restored.query({ date: '2026-12-04' })).matched, 0);
  const result = await restored.query({ date: '2026-12-05', minMs: 18, limit: 1 });
  assert.equal(result.rows.length, 1); assert.equal(result.rows[0].payNo, 'PAY19'); assert.equal(result.matched, 2);
  assert.equal((await restored.query({ payNo: 'PAY19' })).rows.length, 1);
  const obstacle = path.join(directory, 'file'); fs.writeFileSync(obstacle, 'occupied');
  assert.equal(await timing.createLog({ directory: obstacle }).append({}), false);
});

test('real API route exposes trace ID, records authorization failures and preserves buffered order persistence', async () => {
  const { routeApi } = require('../../src/routes/api-router');
  const store = require('../../src/data/store');
  const { issueToken } = require('../../src/domain/auth');
  const { Readable } = require('node:stream');
  async function call(url, body, headers = {}) {
    const request = Readable.from([JSON.stringify(body)]); Object.assign(request, { method: 'POST', headers: { 'content-type': 'application/json', ...headers } });
    const response = { headers: {}, setHeader(k, v) { this.headers[k] = v; }, writeHead(status, h) { this.status = status; Object.assign(this.headers, h); }, end(body) { this.body = JSON.parse(body); } };
    await routeApi(request, response, new URL(url, 'https://test')); await timing.flush(); return response;
  }
  const guest = await call('/api/payments/secret-not-verified/lfwin?phone=13900000000', {});
  assert.equal(guest.status, 401);
  const guestRow = (await timing.query({ traceId: guest.headers['X-Payment-Trace-Id'] })).rows[0];
  assert.equal(guestRow.status, 401); assert.equal(guestRow.payNo, undefined); assert.equal(JSON.stringify(guestRow).includes('13900000000'), false);
  const state = store.getState(), user = state.users[0], product = state.products.find(p => p.id === 'p_apple');
  Object.assign(product, { category: '买商品送会员', membershipGiftDays: 30, supportsCash: true, purePointsOnly: false });
  const token = issueToken({ type: 'user', userId: user.id }), payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
  state.authSessions.push({ subjectType: 'user', subjectId: user.id, tokenId: payload.tokenId, expiresAt: new Date(payload.exp * 1000).toISOString() });
  const response = await call('/api/orders', { paymentMode: 'cash', fulfillmentType: 'pickup', items: [{ productId: product.id, quantity: 1 }], idempotencyKey: 'timed-order-once' }, { authorization: 'Bearer ' + token });
  assert.equal(response.status, 201);
  const trace = (await timing.query({ traceId: response.headers['X-Payment-Trace-Id'] })).rows[0];
  assert.equal(trace.status, 201); assert.equal(trace.orderId, response.body.id); assert.equal(trace.components.database.count, 1);
  assert.equal(trace.components.pospal.count, 0); assert.equal(trace.components.lfwin.count, 0);
});

test('admin timing query requires ledger read, is read-only and does not disclose secret body fields', async () => {
  const { createSeed } = require('../../src/data/seed'), { issueToken } = require('../../src/domain/auth');
  const { handleAdminRoutes } = require('../../src/routes/admin-routes');
  const state = createSeed();
  async function call(role, method = 'GET') {
    const request = { method, headers: {} };
    if (role) {
      const token = issueToken({ type: 'admin', roleId: role }), payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
      state.authSessions.push({ subjectType: 'admin', subjectId: role, tokenId: payload.tokenId, expiresAt: new Date(payload.exp * 1000).toISOString() });
      request.headers.authorization = 'Bearer ' + token;
    }
    let response;
    await handleAdminRoutes({ req: request, url: new URL('https://test/api/admin/payment-timings'), state, send: (_, status, body, headers) => { response = { status, body, headers }; } });
    return response;
  }
  assert.equal((await call(null)).status, 401); assert.equal((await call('customer_service')).status, 403);
  assert.equal((await call('super_admin', 'POST')).status, 405);
  const result = await call('super_admin'); assert.equal(result.status, 200); assert.equal(result.headers['Cache-Control'], 'no-store');
  assert.ok(Array.isArray(result.body.rows));
});
