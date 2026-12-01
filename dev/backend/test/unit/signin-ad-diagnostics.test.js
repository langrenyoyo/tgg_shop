process.env.TGG_STORE_MODE = 'memory';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const diagnostics = require('../../src/services/signin-ad-diagnostics');
const { createSeed } = require('../../src/data/seed');
const signin = require('../../src/services/coin-signin-service');
const { defaults } = require('../../src/services/coin-signin-config');
const NOW = Date.parse('2026-12-01T16:30:00Z');
const context = { userId: 'user-one', sessionId: 'session-one', attemptId: 'attempt-one', stepId: 'step-one', adType: 'rewarded', adUnitId: 'adunit-video111', round: 2 };
const event = { event: 'error', phase: 'load', elapsedMs: 456, errCode: 1004 };
const body = (extra = {}) => ({ diagnosticToken: diagnostics.issueToken(context, NOW), events: [event], ...extra });
function log(t, maxBytes) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tgg-ad-diagnostics-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  return { directory, service: diagnostics.createLog({ directory, maxBytes }) };
}
test('diagnostic tokens bind owner, expiry and signature; payload cannot authorize completion', async t => {
  const { service } = log(t), token = diagnostics.issueToken(context, NOW);
  assert.equal(diagnostics.verifyToken(token, context.userId, NOW).stepId, context.stepId);
  for (const invalid of [token + 'x', token.replace('ey', 'ex'), 'garbage', null]) assert.equal(diagnostics.verifyToken(invalid, context.userId, NOW), null);
  assert.equal(diagnostics.verifyToken(token, 'other', NOW), null);
  assert.equal(diagnostics.verifyToken(token, context.userId, NOW + 86400001), null);
  assert.equal(diagnostics.verifyToken(token, context.userId, NOW - 120000), null);
  assert.equal((await service.accept('other', body(), NOW)).status, 403);
  assert.equal((await service.accept(context.userId, body(), NOW)).accepted, 1);
});
test('strict event schema rejects malformed batches, and allowlisting strips credentials and raw SDK errors', async t => {
  const { service, directory } = log(t);
  for (const events of [[], Array(33).fill(event), [null], [{ ...event, event: 'claim' }], [{ ...event, elapsedMs: -1 }],
    [{ ...event, errCode: '1004' }], [{ ...event, errCode: 1.5 }], [{ ...event, phase: 'private details' }], [{ ...event, isEnded: 'true' }]]) {
    assert.equal((await service.accept(context.userId, body({ events }), NOW)).status, 400);
  }
  const payload = body({ events: [{ ...event, errMsg: 'secret-openid', completionToken: 'secret-proof', userId: 'spoofed' }],
    metadata: { envVersion: 'release', appVersion: '1.2.3', platform: 'android', wechatVersion: '8.0.80', sdkVersion: '3.11.0', token: 'secret-auth', model: 'secret-model' } });
  assert.equal((await service.accept(context.userId, payload, NOW)).ok, true);
  const raw = fs.readFileSync(path.join(directory, 'events.jsonl'), 'utf8');
  for (const secret of ['secret-', payload.diagnosticToken, context.userId, 'spoofed']) assert.equal(raw.includes(secret), false);
  const row = (await service.query()).rows[0];
  assert.equal(row.envVersion, 'release'); assert.equal(row.errCode, 1004); assert.equal(row.round, 2); assert.equal(row.adType, 'rewarded');
  assert.equal((await service.query({ date: '2026-12-02', errors: '1', source: 'client', envVersion: 'release' })).rows.length, 1);
  assert.equal((await service.query({ date: '2026-12-01' })).rows.length, 0);
  assert.equal((await service.query({ adType: 'interstitial' })).rows.length, 0);
  assert.equal((await service.query({ appVersion: '9.0' })).rows.length, 0);
  assert.equal((await service.accept(context.userId, body({ metadata: null }), NOW)).ok, true);
});
test('log rotation stays within three bounded files; queries retain latest records after restart', async t => {
  const { service, directory } = log(t, 2200);
  for (let n = 0; n < 30; n++) assert.equal((await service.accept(context.userId, body({ events: [{ ...event, elapsedMs: n }] }), NOW)).ok, true);
  const files = fs.readdirSync(directory);
  assert.equal(files.length, 3); assert.ok(files.every(name => fs.statSync(path.join(directory, name)).size <= 2200));
  const reloaded = diagnostics.createLog({ directory });
  const result = await reloaded.query({ limit: 2 }); assert.equal(result.rows.length, 2); assert.equal(result.rows[0].elapsedMs, 29);
  assert.ok(result.matched < 30); assert.equal(result.bounded, true);
});
test('diagnostic storage failure is contained and server rows exclude untrusted input and errors', async t => {
  const { service, directory } = log(t), state = createSeed(), user = state.users[0];
  await service.server(state, user, 'step', { sessionId: 'untrusted-secret', completionToken: 'untrusted-token' }, { status: 409, error: 'secret-stack', code: 'STEP_TOO_EARLY' }, 20);
  const raw = JSON.stringify(await service.query()); assert.equal(raw.includes('untrusted'), false); assert.equal(raw.includes('secret-stack'), false);
  assert.equal((await service.query({ errors: '1' })).rows[0].code, 'STEP_TOO_EARLY');
  const obstacle = path.join(directory, 'file'); fs.writeFileSync(obstacle, 'occupied');
  const broken = diagnostics.createLog({ directory: obstacle });
  assert.equal((await broken.accept(context.userId, body(), NOW)).status, 503);
  assert.equal(await broken.server(state, user, 'claim', {}, { ok: true }, 10), false);
});
test('native begin issues a diagnostic-only context; logging cannot advance rounds or points', async t => {
  const old = process.env.SIGNIN_AD_VERIFICATION_MODE; process.env.SIGNIN_AD_VERIFICATION_MODE = 'wechat_client';
  t.after(() => { if (old === undefined) delete process.env.SIGNIN_AD_VERIFICATION_MODE; else process.env.SIGNIN_AD_VERIFICATION_MODE = old; });
  const state = createSeed(), user = state.users[0], { service } = log(t);
  state.config.coinSignin = { ...defaults, enabled: true, minRounds: 1, maxRounds: 1, sequence: ['rewarded'], rewardedAdUnitId: 'adunit-video111' };
  const call = (a, i, now = NOW) => signin.execute(state, user, a, i, { now, persist: async () => {} });
  const sessionId = (await call('start')).session.id, round = await call('round', { sessionId, idempotencyKey: 'diagnostics-round' });
  const input = { sessionId, attemptId: round.attempt.id, stepId: round.attempt.steps[0].id };
  const begin = await call('begin', input); assert.ok(begin.diagnosticToken); assert.notEqual(begin.diagnosticToken, begin.completionToken);
  const before = JSON.stringify(state);
  assert.equal((await service.accept(user.id, { diagnosticToken: begin.diagnosticToken, events: [{ event: 'close', phase: 'active', elapsedMs: 4000, isEnded: true }] }, NOW + 4000)).ok, true);
  assert.equal(JSON.stringify(state), before);
  assert.equal((await call('step', { ...input, completionToken: begin.diagnosticToken, nativeCompletion: { closed: true, isEnded: true } }, NOW + 4000)).code, 'STEP_TOKEN_INVALID');
  assert.equal((await call('claim', { sessionId }, NOW + 4000)).ok, false);
  assert.equal((await call('step', { ...input, completionToken: begin.completionToken, nativeCompletion: { closed: true, isEnded: true } }, NOW + 4000)).session.completedRounds, 1);
  const snapshot = JSON.stringify(state); await service.accept(user.id, { diagnosticToken: begin.diagnosticToken, events: [event] }, NOW + 5000);
  assert.equal(JSON.stringify(state), snapshot, 'late diagnostics remain valid after the business step advances');
});
test('admin diagnostic query requires config:read and never allows mutation', async t => {
  const { handleAdminRoutes } = require('../../src/routes/admin-routes');
  const { issueToken } = require('../../src/domain/auth');
  const state = createSeed();
  async function call(role, method = 'GET') {
    const req = { method, headers: {} };
    if (role) {
      const token = issueToken({ type: 'admin', roleId: role }), payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url'));
      state.authSessions.push({ subjectType: 'admin', subjectId: role, tokenId: payload.tokenId, expiresAt: new Date(payload.exp * 1000).toISOString() });
      req.headers.authorization = `Bearer ${token}`;
    }
    let response;
    await handleAdminRoutes({ state, req, url: new URL('http://localhost/api/admin/coin-signin/ad-events'), send: (_, status, body) => { response = { status, body }; } });
    return response;
  }
  assert.equal((await call(null)).status, 401);
  assert.equal((await call('customer_service')).status, 403);
  assert.equal((await call('super_admin')).status, 200);
  assert.equal((await call('super_admin', 'POST')).status, 405);
});
test('diagnostic upload has a dedicated request rate limit', () => {
  const { checkRateLimit } = require('../../src/http/rate-limit');
  const req = { method: 'POST', headers: {}, socket: { remoteAddress: '192.0.2.91' } }, url = new URL('https://test/api/coin-signin/ad-events');
  const old = process.env.TGG_TEST_BYPASS_ENABLED; delete process.env.TGG_TEST_BYPASS_ENABLED;
  try {
    for (let i = 0; i < 120; i++) assert.equal(checkRateLimit(req, url, NOW).ok, true);
    assert.equal(checkRateLimit(req, url, NOW).status, 429); assert.equal(checkRateLimit(req, url, NOW + 60000).ok, true);
  } finally { if (old !== undefined) process.env.TGG_TEST_BYPASS_ENABLED = old; }
});

const miniSource = file => fs.readFileSync(path.resolve(__dirname, '../../../../wechat-miniprogram', file), 'utf8');
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise(setImmediate); };
test('SDK lifecycle distinguishes load and show failures, early close, timeout and reporter failures', async () => {
  for (const mode of ['ok', 'early', 'load', 'show', 'timeout', 'reporter']) {
    const module = { exports: {} }, handlers = {}, events = []; let timeout;
    const ad = { onClose: fn => { handlers.close = fn; }, offClose() {}, onError: fn => { handlers.error = fn; }, offError() {}, destroy() {},
      load: async () => { if (mode === 'load') throw { errCode: 1004, errMsg: 'private-detail' }; },
      show: async () => { if (mode === 'show') throw { errCode: 2002 }; } };
    vm.runInNewContext(miniSource('utils/signin-ad.js'), { module, wx: { createRewardedVideoAd: () => ad }, setTimeout: fn => { timeout = fn; }, clearTimeout() {} });
    const task = module.exports.showSigninAd({ type: 'rewarded', adUnitId: 'adunit-video111' }, e => { events.push(e); if (mode === 'reporter') throw Error('offline'); });
    const result = task.promise.then(() => true, () => false); await settle();
    if (mode === 'timeout') timeout();
    else if (!['load', 'show'].includes(mode)) handlers.close({ isEnded: mode !== 'early' });
    assert.equal(await result, ['ok', 'reporter'].includes(mode));
    if (mode === 'load' || mode === 'show') {
      assert.equal(events.at(-1).event, 'error'); assert.equal(events.at(-1).phase, mode);
      assert.equal(events.at(-1).errCode, mode === 'load' ? 1004 : 2002);
    } else if (mode === 'timeout') assert.equal(events.at(-1).event, 'timeout');
    else { assert.equal(events.at(-1).event, 'close'); assert.equal(events.at(-1).isEnded, mode !== 'early'); assert.ok(events.some(e => e.event === 'show_success')); }
    assert.equal(JSON.stringify(events).includes('private-detail'), false);
  }
});
test('mobile diagnostic batching retries a transient failure, includes versions and drops stale account events', async () => {
  const module = { exports: {} }, storage = { tgg_user: { id: 'u-one' }, tgg_token: 'token' }, timers = new Map(), calls = [];
  let number = 0, fail = true;
  vm.runInNewContext(miniSource('utils/signin-ad-diagnostics.js'), { module,
    wx: { getStorageSync: key => storage[key], getAccountInfoSync: () => ({ miniProgram: { envVersion: 'trial', version: '1.2' } }),
      getDeviceInfo: () => ({ platform: 'android' }), getAppBaseInfo: () => ({ version: '8.0.80', SDKVersion: '3.11.0' }) },
    setTimeout: (fn, ms) => { timers.set(++number, { fn, ms }); return number; }, clearTimeout: n => timers.delete(n),
    require: () => ({ request: async (url, options) => { calls.push({ url, options }); if (fail) { fail = false; throw Error('offline'); } return { ok: true }; } }) });
  const report = module.exports.createSigninAdReporter('signed-context', 'u-one');
  report({ event: 'load_start', phase: 'load', elapsedMs: 0 });
  report({ event: 'error', phase: 'load', elapsedMs: 50, errCode: 1004 }); await settle();
  assert.equal(calls.length, 1); assert.equal(calls[0].options.data.events.length, 2); assert.equal(calls[0].options.timeout, 5000);
  assert.equal(calls[0].options.data.metadata.envVersion, 'trial'); assert.equal(calls[0].options.data.metadata.wechatVersion, '8.0.80');
  const retry = [...timers.values()].find(t => t.ms === 1500); assert.ok(retry); retry.fn(); await settle();
  assert.equal(calls.length, 2);
  storage.tgg_user = { id: 'u-two' }; report(event); await settle(); assert.equal(calls.length, 2);
  assert.equal(module.exports.createSigninAdReporter('other', 'u-one'), undefined);
});
test('admin diagnostic rendering escapes text and explains SDK error codes', async () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../../../frontend/admin/js/signin-diagnostics.js'), 'utf8');
  const ui = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const html = ui.renderSigninDiagnostics({ rows: [{ at: new Date(NOW).toISOString(), source: 'client', event: 'error', phase: 'load', adType: 'rewarded', errCode: 1004,
    userRef: '<img onerror="bad">', sessionId: '<script>bad</script>', appVersion: '1.2', elapsedMs: 42 }], matched: 1 });
  assert.match(html, /暂无可展示广告/); assert.equal(html.includes('<script>'), false); assert.equal(html.includes('<img '), false);
  assert.match(ui.signinDiagnosticsPanel(), /data-signin-diagnostics-query/);
});
