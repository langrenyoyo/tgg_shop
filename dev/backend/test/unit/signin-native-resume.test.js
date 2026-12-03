process.env.TGG_STORE_MODE = 'memory';
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
const { createSeed } = require('../../src/data/seed');
const service = require('../../src/services/coin-signin-service');
const { defaults } = require('../../src/services/coin-signin-config');
const root = path.resolve(__dirname, '../../../../wechat-miniprogram');
const settle = async () => { for (let i = 0; i < 15; i++) await new Promise(setImmediate); };
function fixture(t, options = {}) {
  const previous = process.env.SIGNIN_AD_VERIFICATION_MODE;
  process.env.SIGNIN_AD_VERIFICATION_MODE = 'wechat_client';
  t.after(() => { if (previous === undefined) delete process.env.SIGNIN_AD_VERIFICATION_MODE; else process.env.SIGNIN_AD_VERIFICATION_MODE = previous; });
  const state = createSeed(), user = state.users[0];
  state.coinSignin = { sessions: [], ledger: [] };
  state.config.coinSignin = { ...structuredClone(defaults), enabled: true, rewardAsset: 'points', minRounds: 2, maxRounds: 2,
    intervalSeconds: 60, sequence: ['rewarded', 'interstitial'], rewardedAdUnitId: 'adunit-video111', interstitialAdUnitId: 'adunit-popup111', ...options.config };
  const clock = { now: Date.parse('2026-11-29T03:00:00Z') };
  class FakeDate extends Date { static now() { return clock.now; } }
  const storage = { tgg_user: { id: user.id }, tgg_token: 'test-only' }, calls = [], ads = [], showAttempts = [], timers = new Map();
  // Most resume scenarios exercise an SDK that actually rejects early interstitials.
  // A zero interval models an SDK that allows immediate display.
  const sdkInterstitialIntervalMs = options.sdkInterstitialIntervalMs ?? 60000;
  let lastCloseAt = 0, nextTimer = 0, page, feedPage, observerCallback, lostStep = options.lostStep, lostRound = options.lostRound, lostFallback = options.lostFallback, lostFeedStep = options.lostFeedStep;
  const wx = {
    getStorageSync: key => storage[key], setStorageSync: (key, value) => { storage[key] = structuredClone(value); },
    removeStorageSync: key => { delete storage[key]; }, enableAlertBeforeUnload() {}, disableAlertBeforeUnload() {},
    createIntersectionObserver: () => ({ relativeToViewport() { return this; }, observe(selector, callback) { observerCallback = callback; callback({ intersectionRatio: 1 }); }, disconnect() {} })
  };
  const makeAd = type => {
    const handlers = {};
    const ad = { type, handlers, onClose: fn => { handlers.close = fn; }, offClose: () => { delete handlers.close; },
      onError: fn => { handlers.error = fn; }, offError: () => { delete handlers.error; }, destroyed: false,
      destroy: () => { ad.destroyed = true; }, load: async () => {}, show: async () => {
        showAttempts.push({ type, at: clock.now });
        if (type === 'interstitial' && options.stallInterstitial) return new Promise(() => {});
        if (type === 'interstitial' && options.interstitialError) throw { errCode: options.interstitialError };
        if (type === 'interstitial' && lastCloseAt && clock.now - lastCloseAt < sdkInterstitialIntervalMs) throw { errCode: 2002 };
        ads.push(ad);
      } };
    return ad;
  };
  wx.createRewardedVideoAd = () => makeAd('rewarded'); wx.createInterstitialAd = () => makeAd('interstitial');
  if (options.unsupportedInterstitial) delete wx.createInterstitialAd;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(root, 'utils/signin-ad.js'), 'utf8'), {
    module, wx, Date: FakeDate, setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout: id => timers.delete(id)
  });
  const request = async (url, opts = {}) => {
    calls.push({ action: url.split('/').at(-1), data: opts.data });
    const action = url.split('/').at(-1);
    if (action === 'home') {
      if (options.productsFail) throw Error('products offline');
      return { recommendProducts: Array.from({ length: 6 }, (_, i) => ({ id: 'p' + i, name: '推荐商品' + i, image: '/product.jpg', cashPrice: i + 2 })) };
    }
    if (action === 'step' && opts.data?.nativeCompletion?.adType === 'feed' && lostFeedStep === 'before') { lostFeedStep = null; throw Error('feed response lost before commit'); }
    if (action === 'step' && lostStep === 'before') { lostStep = null; throw Error('network interrupted before commit'); }
    const result = action === 'status' ? service.status(state, user, clock.now)
      : await service.execute(state, user, action, opts.data, { now: clock.now, persist: async () => {} });
    if (action === 'step' && lostStep === 'after') { lostStep = null; throw Error('network interrupted after commit'); }
    if (action === 'round' && lostRound) { lostRound = false; throw Error('round response lost'); }
    if (action === 'fallback' && lostFallback) { lostFallback = false; throw Error('fallback response lost'); }
    if (action === 'step' && opts.data?.nativeCompletion?.adType === 'feed' && lostFeedStep === 'after') { lostFeedStep = null; throw Error('feed response lost after commit'); }
    if (!result.ok) throw Object.assign(Error(result.error), { statusCode: result.status });
    return structuredClone(result);
  };
  const createPage = () => {
    let fresh;
    vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/coin-signin/index.js'), 'utf8'), {
      Page: value => { fresh = value; }, wx, Date: FakeDate, setInterval: () => 1, clearInterval() {},
      setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout: id => timers.delete(id),
      require: name => name.endsWith('/api') ? { request } : module.exports
    });
    fresh.setData = (values, callback) => { Object.assign(fresh.data, values); callback?.(); }; fresh.owner = user.id; fresh.hidden = false;
    page = fresh; return fresh;
  };
  createPage();
  wx.navigateTo = ({ url, success, fail }) => {
    if (!url.startsWith('/pages/signin-feed/')) { feedPage?.onHide(); success?.({}); return; }
    if (options.navigationFails) { fail?.({}); return; }
    page.onHide();
    vm.runInNewContext(fs.readFileSync(path.join(root, 'pages/signin-feed/index.js'), 'utf8'), {
      Page: value => { feedPage = value; }, wx, Date: FakeDate, setInterval: () => 1, clearInterval() {},
      setTimeout: fn => { timers.set(++nextTimer, fn); return nextTimer; }, clearTimeout: id => timers.delete(id),
      require: name => name.endsWith('/api') ? { request, resolveAssetUrl: value => value ? 'https://test.local' + value : '' } : module.exports
    });
    feedPage.setData = (values, callback) => { Object.assign(feedPage.data, values); callback?.(); };
    feedPage.onLoad(Object.fromEntries(new URL(url, 'https://test.local').searchParams)); feedPage.onShow(); success?.({});
  };
  wx.navigateBack = ({ success, fail } = {}) => {
    if (options.backFails) { fail?.({}); return; }
    feedPage?.onUnload(); feedPage = null; page.onShow(); success?.({});
  };
  const close = async (seconds = 10, ended = true) => {
    const ad = ads.at(-1); clock.now += seconds * 1000;
    assert.ok(ad?.handlers.close, 'an actual shown ad must provide its close callback');
    lastCloseAt = clock.now;
    ad.handlers.close(ad.type === 'rewarded' ? { isEnded: ended } : undefined); await settle();
  };
  const advance = async seconds => { clock.now += seconds * 1000; if (!page.hidden) page.tick(); if (feedPage && !feedPage.hidden) feedPage.tick(); await settle(); };
  return { state, user, clock, storage, calls, ads, showAttempts, timers, request, createPage, close, advance,
    back: async () => { wx.navigateBack(); await settle(); },
    visible: ratio => observerCallback?.({ intersectionRatio: ratio }), get page() { return page; }, get feedPage() { return feedPage; } };
}

test('an actual SDK 2002 waits before retrying the interstitial without replaying the verified video', async t => {
  const h = fixture(t), initialPoints = h.user.points;
  await h.page.load(); assert.equal(h.ads.length, 0, 'never auto-play a rewarded video');
  for (let round = 1; round <= 2; round++) {
    const opening = h.page.openSignin(); await settle();
    assert.equal(h.ads.at(-1).type, 'rewarded'); await h.close(20); await opening;
    assert.equal(h.page.data.session.completedRounds, round - 1);
    assert.equal(h.page.data.adRetryCountdown, 60);
    assert.match(h.page.data.error, /2002/);
    assert.equal(h.showAttempts.at(-1).type, 'interstitial', 'try the SDK before starting a retry countdown');
    assert.match(h.page.data.stepProgress, /本轮已完成 1\/2 步，下一步：插屏广告/);
    assert.equal(h.page.data.autoResumeInterstitial, true);
    const count = h.ads.length;
    await h.advance(59); await h.page.openSignin(); await h.page.getRound();
    assert.equal(h.ads.length, count, 'no repeated SDK calls during the wait');
    await h.advance(1); assert.equal(h.ads.length, count + 1);
    assert.equal(h.ads.at(-1).type, 'interstitial');
    await h.close(2);
    assert.equal(h.page.data.session.completedRounds, round);
    if (round < 2) { await h.advance(60); assert.equal(h.ads.length, count + 1, 'next rewarded video still needs a tap'); }
  }
  assert.deepEqual(h.ads.map(ad => ad.type), ['rewarded', 'interstitial', 'rewarded', 'interstitial']);
  assert.equal(h.calls.filter(call => call.action === 'round').length, 2);
  await h.page.claim(); await h.page.claim();
  assert.equal(h.user.points, initialPoints + 10);
  assert.equal(h.state.pointLedger.filter(row => row.changeType === 'signin_reward').length, 1);
});

for (const sequence of [['interstitial', 'rewarded'], ['rewarded', 'interstitial']]) {
  test(`an SDK allowing ${sequence.join(' -> ')} plays consecutive steps without a preset 60 second wait`, async t => {
    const h = fixture(t, { sdkInterstitialIntervalMs: 0 }), initialPoints = h.user.points;
    h.state.config.coinSignin.sequence = sequence;
    h.state.config.coinSignin.intervalSeconds = 10;
    await h.page.load(); assert.equal(h.showAttempts.length, 0);
    for (let round = 0; round < 2; round++) {
      const opening = h.page.openSignin(); await settle();
      assert.equal(h.ads.at(-1).type, sequence[0]);
      await h.close(2);
      assert.equal(h.ads.at(-1).type, sequence[1], 'the next step starts immediately after close and server verification');
      assert.equal(h.page.data.adRetryCountdown, 0);
      assert.equal(h.showAttempts.at(-1).at, h.clock.now);
      await h.close(2); await opening;
      assert.equal(h.page.data.session.completedRounds, round + 1);
      assert.equal(h.page.data.adRetryCountdown, 0);
      if (!round) {
        assert.equal(h.page.data.countdown, 10, 'the configured server round interval is independent');
        await h.page.openSignin(); assert.equal(h.ads.length, 2);
        await h.advance(10); assert.equal(h.ads.length, 2, 'the next round still requires a user tap');
      }
    }
    assert.deepEqual(h.ads.map(ad => ad.type), [...sequence, ...sequence]);
    assert.equal(h.showAttempts.length, 4, 'no extra failed or repeated SDK calls');
    await h.page.claim(); await h.page.claim();
    assert.equal(h.user.points, initialPoints + 10);
    assert.equal(h.state.pointLedger.filter(row => row.changeType === 'signin_reward').length, 1);
  });
}

test('entry, refresh and reentry never request or show an initial interstitial, including legacy sequences', async t => {
  const h = fixture(t);
  h.state.config.coinSignin.sequence = ['interstitial', 'rewarded', 'interstitial'];
  await h.page.load(); await h.page.load();
  h.page.onHide(); h.page.onShow(); await settle(); await h.advance(120);
  assert.equal(h.ads.length, 0);
  assert.equal(h.calls.every(call => call.action === 'status'), true);
  assert.equal(h.state.coinSignin.sessions.length, 0);
  const opening = h.page.openSignin(); await settle();
  assert.equal(h.ads.at(-1).type, 'interstitial', 'configured round ads remain available after a sign-in tap');
  h.page.onUnload(); await opening;
});

test('one interstitial followed by one video waits before the next interstitial only after an SDK frequency error', async t => {
  const h = fixture(t);
  h.state.config.coinSignin.sequence = ['interstitial', 'rewarded'];
  h.state.config.coinSignin.intervalSeconds = 10;
  const initialPoints = h.user.points;
  await h.page.load(); assert.equal(h.ads.length, 0);
  let opening = h.page.openSignin(); await settle();
  assert.equal(h.ads.at(-1).type, 'interstitial');
  await h.close(2);
  assert.equal(h.ads.at(-1).type, 'rewarded');
  assert.equal(h.page.data.adRetryCountdown, 0, 'interstitial-to-video transition adds no 60-second wait');
  assert.equal(h.page.data.session.completedRounds, 0);
  await h.close(20); await opening;
  assert.equal(h.page.data.session.completedRounds, 1); assert.equal(h.page.data.countdown, 10);
  await h.advance(10); assert.equal(h.ads.length, 2, 'round two still requires a tap');
  await h.page.openSignin();
  assert.equal(h.page.data.adRetryCountdown, 60, 'SDK 2002 starts a retry wait instead of a preset close-time wait');
  assert.equal(h.showAttempts.at(-1).type, 'interstitial'); assert.match(h.page.data.error, /2002/);
  await h.advance(60); assert.equal(h.ads.at(-1).type, 'interstitial');
  await h.close(2); assert.equal(h.ads.at(-1).type, 'rewarded', 'same user-started round continues after automatic retry');
  await h.close(20);
  assert.equal(h.page.data.session.completedRounds, 2);
  assert.deepEqual(h.ads.map(ad => ad.type), ['interstitial', 'rewarded', 'interstitial', 'rewarded']);
  await h.page.claim(); await h.page.claim();
  assert.equal(h.user.points, initialPoints + 10);
  assert.equal(h.state.pointLedger.filter(row => row.changeType === 'signin_reward').length, 1);
});

for (const order of ['show-before-close', 'show-after-close']) {
  test(`interstitial-to-video chaining survives SDK hide/show (${order}) without replaying the interstitial`, async t => {
    const h = fixture(t); h.state.config.coinSignin.sequence = ['interstitial', 'rewarded'];
    await h.page.load();
    const opening = h.page.openSignin(); await settle();
    h.page.onHide();
    if (order === 'show-before-close') h.page.onShow();
    await h.close(2);
    if (order === 'show-after-close') { await opening; h.page.onShow(); await settle(); }
    assert.deepEqual(h.ads.map(ad => ad.type), ['interstitial', 'rewarded']);
    assert.equal(h.page.data.adRetryCountdown, 0);
    await h.close(20); await opening;
    assert.equal(h.page.data.session.completedRounds, 1);
  });
}

test('switching the configured order preserves an already-started session and applies only to new sessions', async t => {
  const h = fixture(t); await h.page.load();
  const result = await h.request('/api/coin-signin/start');
  const before = JSON.stringify(h.state.coinSignin.sessions[0]);
  h.state.config.coinSignin.sequence = ['interstitial', 'rewarded'];
  const old = await h.request('/api/coin-signin/start');
  assert.equal(old.session.id, result.session.id); assert.deepEqual(old.config.sequence, ['rewarded', 'interstitial']);
  assert.equal(JSON.stringify(h.state.coinSignin.sessions[0]), before);
  h.clock.now += 86400000;
  const fresh = await h.request('/api/coin-signin/start');
  assert.deepEqual(fresh.config.sequence, ['interstitial', 'rewarded']); assert.notEqual(fresh.session.id, result.session.id);
});

test('native round and status resume the same verified video across refresh and a second client', async t => {
  const h = fixture(t); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  const session = h.page.data.session, attemptId = h.page.currentAttempt.attempt.id;
  const result = await h.request('/api/coin-signin/round', { data: { sessionId: session.id, idempotencyKey: 'other-client-request' } });
  assert.equal(result.attempt.id, attemptId); assert.equal(result.attempt.nextStep, 1);
  const status = await h.request('/api/coin-signin/status');
  assert.equal(status.attempt.id, attemptId); assert.equal(status.attempt.nextStep, 1);
  assert.doesNotMatch(JSON.stringify(status), /completionToken|receiptId|beganAt/);
  h.page.onUnload(); h.createPage(); await h.page.load();
  assert.equal(h.page.currentAttempt.attempt.id, attemptId);
  assert.equal(h.page.data.autoResumeInterstitial, false);
  await h.advance(60); assert.equal(h.ads.length, 1, 'reentry never auto-plays an interstitial');
  const continuing = h.page.openSignin(); await settle();
  assert.equal(h.ads.at(-1).type, 'interstitial'); await h.close(2); await continuing;
  assert.equal(h.page.data.session.completedRounds, 1);
  assert.equal(h.ads.filter(ad => ad.type === 'rewarded').length, 1);
});

for (const callbackOrder of ['show-before-close', 'show-after-close']) {
  test(`ad overlay hide/show (${callbackOrder}) keeps the native close callback and verified video`, async t => {
    const h = fixture(t); await h.page.load();
    const opening = h.page.openSignin(); await settle(); const ad = h.ads.at(-1);
    h.page.onHide(); assert.equal(ad.destroyed, false);
    if (callbackOrder === 'show-before-close') h.page.onShow();
    await h.close(20); await opening;
    if (callbackOrder === 'show-after-close') { h.page.onShow(); await settle(); }
    assert.equal(h.page.currentAttempt.attempt.nextStep, 1);
    await h.advance(60); assert.equal(h.ads.at(-1).type, 'interstitial');
    h.page.onHide(); await h.close(2); h.page.onShow(); await settle();
    assert.equal(h.page.data.session.completedRounds, 1);
    assert.equal(h.ads.filter(item => item.type === 'rewarded').length, 1);
  });
}

for (const lostStep of ['before', 'after']) {
  test(`lost video completion response (${lostStep} commit) survives reload without replaying video`, async t => {
    const h = fixture(t, { lostStep }); await h.page.load();
    const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
    assert.equal(h.page.data.pendingStep, true);
    const attemptId = h.page.currentAttempt.attempt.id;
    h.page.onUnload(); h.createPage(); await h.page.load();
    assert.equal(h.page.currentAttempt.attempt.id, attemptId);
    assert.equal(h.page.data.pendingStep, true);
    await h.advance(60); assert.equal(h.ads.length, 1, 'reload waits for a sign-in tap');
    const continuing = h.page.openSignin(); await settle(); await h.close(2); await continuing;
    assert.equal(h.page.data.session.completedRounds, 1);
    assert.equal(h.ads.filter(ad => ad.type === 'rewarded').length, 1);
  });
}

test('a second SDK 2002 automatically retries the same interstitial and a lost round response cannot reset it', async t => {
  const h = fixture(t, { lostRound: true }); await h.page.load();
  await h.page.openSignin(); assert.match(h.page.data.error, /round response lost/); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  const id = h.page.currentAttempt.attempt.id;
  await h.advance(60);
  h.ads.at(-1).handlers.error({ errCode: 2002 }); await settle();
  assert.equal(h.page.data.adRetryCountdown, 60);
  await h.advance(60); assert.equal(h.ads.at(-1).type, 'interstitial'); await h.close(2);
  assert.equal(h.page.data.session.completedRounds, 1);
  assert.equal(h.state.coinSignin.sessions[0].attempt.id, id);
  assert.equal(h.ads.filter(ad => ad.type === 'rewarded').length, 1);
});

test('leaving during the interstitial countdown pauses auto-play; returning needs a tap and an early close earns no step', async t => {
  const h = fixture(t); await h.page.load();
  let opening = h.page.openSignin(); await settle(); await h.close(2, false); await opening;
  assert.equal(h.page.currentAttempt.attempt.nextStep, 0);
  assert.equal(h.calls.filter(call => call.action === 'step').length, 0);
  opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  assert.equal(h.page.currentAttempt.attempt.nextStep, 1);
  const count = h.ads.length;
  h.page.onHide(); await h.advance(60);
  assert.equal(h.ads.length, count);
  h.page.onShow(); await settle(); assert.equal(h.ads.length, count);
  const continuing = h.page.openSignin(); await settle(); assert.equal(h.ads.at(-1).type, 'interstitial');
  await h.close(2); await continuing; assert.equal(h.page.data.session.completedRounds, 1);
});

test('account changes and page unload cannot report the old video as completed', async t => {
  for (const change of ['account', 'unload']) {
    const h = fixture(t); await h.page.load();
    const opening = h.page.openSignin(); await settle();
    if (change === 'account') h.storage.tgg_user = { id: 'other-user' };
    else h.page.onUnload();
    if (change === 'account') await h.close(20);
    await opening;
    assert.equal(h.calls.some(call => call.action === 'step'), false);
    assert.equal(h.state.coinSignin.sessions[0].attempt.nextStep, 0);
  }
});

test('expired attempts cannot be resumed or credited; a fresh day never inherits the last day video', async t => {
  const h = fixture(t); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  const id = h.page.currentAttempt.attempt.id;
  h.clock.now += 31 * 60000;
  const status = await h.request('/api/coin-signin/status'); assert.equal(status.attempt, null);
  const fresh = await h.request('/api/coin-signin/round', { data: { sessionId: status.session.id, idempotencyKey: 'after-expiry-request' } });
  assert.notEqual(fresh.attempt.id, id); assert.equal(fresh.attempt.nextStep, 0);
  h.clock.now = Date.parse('2026-11-29T16:00:00Z');
  const nextDay = await h.request('/api/coin-signin/status');
  assert.equal(nextDay.session, null); assert.equal(nextDay.attempt, null);
});

test('expired unconfirmed reports are discarded so a new attempt is not trapped in verification retries', async t => {
  const h = fixture(t, { lostStep: 'before' }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  assert.equal(h.page.data.pendingStep, true);
  const oldId = h.page.currentAttempt.attempt.id;
  h.clock.now += 31 * 60000;
  await h.page.load();
  assert.equal(h.page.data.pendingStep, false);
  assert.equal(h.storage[h.page.storageKey()], undefined);
  assert.equal(h.page.currentAttempt, null);
  assert.equal(h.state.coinSignin.sessions[0].attempt.id, oldId, 'entry does not request another attempt');
  assert.equal(h.ads.length, 1, 'a fresh rewarded video still needs a tap');
});

test('pause during an uncertain video report preserves it and continue verifies before showing an interstitial', async t => {
  const h = fixture(t, { lostStep: 'before' }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  h.page.exit(); h.page.confirmExit();
  assert.ok(h.storage[h.page.storageKey()]); assert.equal(h.page.data.pendingStep, true);
  await h.advance(60); assert.equal(h.ads.length, 1, 'explicit pause suppresses automatic ads');
  const continuing = h.page.openSignin(); await settle();
  assert.equal(h.ads.at(-1).type, 'interstitial');
  await h.close(2); await continuing;
  assert.equal(h.page.data.session.completedRounds, 1);
  assert.equal(h.ads.filter(ad => ad.type === 'rewarded').length, 1);
});

test('resuming after the first interstitial receipt never auto-plays the next rewarded video', async t => {
  const h = fixture(t, { lostStep: 'before' });
  h.state.config.coinSignin.sequence = ['interstitial', 'rewarded', 'interstitial'];
  await h.page.load(); assert.equal(h.ads.length, 0);
  const opening = h.page.openSignin(); await settle(); await h.close(2); await opening;
  assert.equal(h.page.data.pendingStep, true);
  await h.page.load();
  assert.equal(h.page.data.pendingStep, true);
  assert.equal(h.page.currentAttempt.attempt.nextStep, 0);
  assert.deepEqual(h.ads.map(ad => ad.type), ['interstitial']);
});

const fallbackConfig = { interstitialFeedFallback: true, sequence: ['rewarded', 'interstitial'], intervalSeconds: 30, feedAdUnitId: 'adunit-feed1111' };
const feedEvent = h => ({ currentTarget: { dataset: { key: h.feedPage.data.viewKey } } });
async function feedSeconds(h, seconds) { for (let n = 0; n < seconds; n++) await h.advance(1); }

test('new flow prefers a successful interstitial, never shows fallback feed, and enforces the final configured wait before one award', async t => {
  const h = fixture(t, { config: fallbackConfig, sdkInterstitialIntervalMs: 0 }), points = h.user.points;
  await h.page.load();
  for (let round = 1; round <= 2; round++) {
    const opening = h.page.openSignin(); await settle(); assert.equal(h.ads.at(-1).type, 'rewarded');
    await h.close(20); assert.equal(h.ads.at(-1).type, 'interstitial');
    await h.close(2); await opening;
    assert.equal(h.page.data.session.completedRounds, round); assert.equal(h.page.data.countdown, 30);
    assert.equal(h.page.feedTask, undefined); assert.equal(h.calls.some(call => call.action === 'fallback'), false);
    if (round === 2) { await h.page.claim(); assert.equal(h.user.points, points, 'final wait cannot be bypassed by claim'); }
    await h.advance(30);
  }
  await h.page.claim(); await h.page.claim();
  assert.equal(h.user.points, points + 10); assert.equal(h.state.coinSignin.ledger.length, 1);
});

for (const code of [1004, 2002]) test(`SDK ${code} immediately switches to a loaded 30 second feed, then a separate 30 second round wait`, async t => {
  const h = fixture(t, { config: fallbackConfig, interstitialError: code }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20);
  assert.ok(h.feedPage); assert.equal(h.page.hidden, true); assert.equal(h.page.data.adRetryCountdown, 0);
  assert.equal(h.calls.filter(call => call.action === 'fallback').length, 1);
  assert.equal(h.feedPage.data.products.length, 4);
  assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0);
  await h.feedPage.completeAndReturn(); assert.ok(h.feedPage, 'early return button cannot be called programmatically');
  await feedSeconds(h, 5); assert.equal(h.feedPage.data.remaining, 30, 'loading time never counts');
  await h.feedPage.feedLoaded(feedEvent(h));
  h.visible(0); await feedSeconds(h, 10); assert.equal(h.feedPage.data.remaining, 30, 'off-screen time never counts');
  h.visible(1); await feedSeconds(h, 29);
  assert.equal(h.feedPage.data.remaining, 1); assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0);
  await feedSeconds(h, 1); await opening;
  assert.equal(h.feedPage.data.complete, true); assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0, 'countdown alone does not complete a round');
  await h.feedPage.completeAndReturn(); await settle();
  assert.equal(h.feedPage, null); assert.equal(h.page.data.session.completedRounds, 1); assert.equal(h.page.data.countdown, 30);
  const before = h.showAttempts.length; await h.page.openSignin(); assert.equal(h.showAttempts.length, before);
  await h.advance(30); assert.equal(h.showAttempts.length, before, 'next rewarded video needs a user tap');
  assert.equal(h.ads.filter(ad => ad.type === 'rewarded').length, 1);
});

test('early rewarded close cannot switch to feed or credit a round', async t => {
  const h = fixture(t, { config: fallbackConfig }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(2, false); await opening;
  assert.equal(h.page.data.session.completedRounds, 0); assert.equal(h.showAttempts.length, 1);
  assert.equal(h.calls.some(call => call.action === 'fallback'), false);
});

test('feed error and page exit preserve the verified video; retry restarts a fresh visible 30 seconds', async t => {
  const h = fixture(t, { config: fallbackConfig }); await h.page.load();
  let opening = h.page.openSignin(); await settle(); await h.close(20);
  const staleEvent = feedEvent(h), id = h.state.coinSignin.sessions[0].attempt.id;
  h.feedPage.feedError({ ...staleEvent, detail: { errCode: 1004 } }); await opening;
  assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0); assert.match(h.feedPage.data.error, /信息流/);
  await h.feedPage.load(); await h.feedPage.feedLoaded(feedEvent(h)); await feedSeconds(h, 10);
  assert.equal(h.feedPage.data.remaining, 20);
  h.feedPage.onHide(); await h.advance(60); h.feedPage.onShow(); await settle();
  assert.equal(h.feedPage.data.remaining, 20, 'background time pauses the current display countdown');
  await h.back();
  assert.equal(h.page.data.busy, false); assert.equal(h.page.currentAttempt.attempt.id, id);
  opening = h.page.openSignin(); await settle();
  assert.equal(h.feedPage.data.remaining, 30); assert.equal(h.feedPage.data.ready, false);
  h.feedPage.feedError({ ...staleEvent, detail: { errCode: 1004 } });
  assert.equal(h.feedPage.data.error, '', 'stale component errors do not affect a newly opened page');
  await h.feedPage.feedLoaded(feedEvent(h)); await feedSeconds(h, 30); await opening;
  await h.feedPage.completeAndReturn(); await settle();
  assert.equal(h.page.data.session.completedRounds, 1); assert.equal(h.ads.filter(ad => ad.type === 'rewarded').length, 1);
  assert.equal(h.showAttempts.filter(ad => ad.type === 'interstitial').length, 1, 'feed retry never replays the failed interstitial');
});

test('a lost fallback response resumes the server-selected feed without replaying either native ad', async t => {
  const h = fixture(t, { config: fallbackConfig, lostFallback: true }); await h.page.load();
  let opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  assert.match(h.page.data.error, /fallback response lost/);
  opening = h.page.openSignin(); await settle(); assert.ok(h.feedPage);
  await h.feedPage.feedLoaded(feedEvent(h)); await feedSeconds(h, 30); await opening;
  await h.feedPage.completeAndReturn(); await settle();
  assert.equal(h.page.data.session.completedRounds, 1); assert.equal(h.showAttempts.length, 2);
});

test('interstitial startup timeout switches to feed and feed loading timeout cannot earn a round', async t => {
  const h = fixture(t, { config: fallbackConfig, stallInterstitial: true }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20);
  const startup = [...h.timers.values()].at(-1); startup(); await settle();
  assert.ok(h.feedPage); assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0);
  [...h.timers.values()].at(-1)(); await opening;
  assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0); assert.match(h.feedPage.data.error, /加载超时/);
});

test('unsupported native interstitial capability selects feed and paused feed cannot complete the step', async t => {
  const h = fixture(t, { config: fallbackConfig, unsupportedInterstitial: true }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20);
  assert.ok(h.feedPage); assert.equal(h.calls.find(call => call.action === 'fallback').data.reason, 'unsupported');
  await h.back(); await opening; assert.equal(h.page.data.session.completedRounds, 0);
});

test('fallback selection and feed completion bind owner, issued token, actual load and duration; repeated calls stay idempotent', async t => {
  const h = fixture(t, { config: fallbackConfig });
  let result = await h.request('/api/coin-signin/start');
  const sessionId = result.session.id;
  result = await h.request('/api/coin-signin/round', { data: { sessionId, idempotencyKey: 'feed-binding-round' } });
  const first = { sessionId, attemptId: result.attempt.id, stepId: result.attempt.steps[0].id };
  const video = await h.request('/api/coin-signin/begin', { data: first });
  await assert.rejects(h.request('/api/coin-signin/fallback', { data: { ...first, completionToken: video.completionToken, reason: 'sdk_error' } }));
  h.clock.now += 20000;
  result = await h.request('/api/coin-signin/step', { data: { ...first, completionToken: video.completionToken, nativeCompletion: { closed: true, isEnded: true } } });
  const second = { ...first, stepId: result.attempt.steps[1].id };
  const interstitial = await h.request('/api/coin-signin/begin', { data: second });
  const fallback = { ...second, completionToken: interstitial.completionToken, reason: 'sdk_error' };
  assert.equal((await service.execute(h.state, h.state.users[1], 'fallback', fallback, { now: h.clock.now, persist: async () => {} })).ok, false);
  await assert.rejects(h.request('/api/coin-signin/fallback', { data: { ...fallback, completionToken: 'forged' } }));
  const switched = await h.request('/api/coin-signin/fallback', { data: fallback });
  assert.equal(switched.attempt.steps[1].type, 'feed');
  assert.equal((await h.request('/api/coin-signin/fallback', { data: fallback })).attempt.id, switched.attempt.id, 'lost fallback responses retry with the original issued token');
  const feed = await h.request('/api/coin-signin/begin', { data: second });
  assert.notEqual(feed.completionToken, interstitial.completionToken);
  const proof = { ...second, completionToken: feed.completionToken, nativeCompletion: { closed: true, isEnded: true, adType: 'feed', visibleMs: 30000 } };
  h.clock.now += 60000;
  await assert.rejects(h.request('/api/coin-signin/step', { data: proof }), /30 秒/);
  await h.request('/api/coin-signin/begin', { data: { ...second, completionToken: feed.completionToken, feedLoaded: true } });
  h.clock.now += 29999;
  await assert.rejects(h.request('/api/coin-signin/step', { data: proof }), /30 秒/);
  h.clock.now += 1;
  await assert.rejects(h.request('/api/coin-signin/step', { data: { ...proof, completionToken: interstitial.completionToken } }));
  await assert.rejects(h.request('/api/coin-signin/step', { data: { ...proof, nativeCompletion: { closed: true } } }));
  assert.equal((await h.request('/api/coin-signin/step', { data: proof })).session.completedRounds, 1);
  assert.equal((await h.request('/api/coin-signin/step', { data: proof })).session.completedRounds, 1);
});

test('new fallback settings apply to new sessions while existing sessions retain their sequence, wait and fallback policy', async t => {
  const h = fixture(t); const existing = await h.request('/api/coin-signin/start');
  const snapshot = JSON.stringify(h.state.coinSignin.sessions[0]);
  Object.assign(h.state.config.coinSignin, fallbackConfig);
  let status = await h.request('/api/coin-signin/status');
  assert.equal(status.config.interstitialFeedFallback, false); assert.equal(status.config.intervalSeconds, 60);
  assert.equal(JSON.stringify(h.state.coinSignin.sessions[0]), snapshot);
  h.clock.now += 86400000; status = await h.request('/api/coin-signin/start');
  assert.notEqual(status.session.id, existing.session.id); assert.equal(status.config.interstitialFeedFallback, true);
  assert.equal(status.config.intervalSeconds, 30); assert.deepEqual(status.config.sequence, ['rewarded', 'interstitial']);
});

test('account switch and explicit pause during feed never report completion, and large clock jumps do not substitute for 30 visible seconds', async t => {
  for (const action of ['account', 'pause', 'unload']) {
    const h = fixture(t, { config: fallbackConfig }); await h.page.load();
    const opening = h.page.openSignin(); await settle(); await h.close(20);
    await h.feedPage.feedLoaded(feedEvent(h)); await h.advance(300);
    assert.ok(h.feedPage.data.remaining >= 28, 'suspended timers never count the full wall clock gap');
    if (action === 'account') { h.storage.tgg_user = { id: 'other-user' }; h.feedPage.tick(); }
    else if (action === 'pause') await h.back();
    else h.feedPage.onUnload();
    await opening;
    assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0);
    assert.equal(h.calls.filter(call => call.action === 'step').length, 1, 'only the preceding video was confirmed');
  }
});

test('independent feed duration uses the session snapshot and remains separate from the round interval', async t => {
  const h = fixture(t, { config: { ...fallbackConfig, feedDisplaySeconds: 12, intervalSeconds: 37 } }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  assert.equal(h.feedPage.data.durationSeconds, 12);
  h.state.config.coinSignin.feedDisplaySeconds = 4;
  await h.feedPage.feedLoaded(feedEvent(h)); await feedSeconds(h, 11);
  assert.equal(h.feedPage.data.remaining, 1);
  await assert.rejects(h.request('/api/coin-signin/step', { data: { ...h.feedPage.context, completionToken: h.feedPage.completionToken,
    nativeCompletion: { closed: true, isEnded: true, adType: 'feed', visibleMs: 12000 } } }), /12 秒/, 'server enforces the session duration even if the client claims completion');
  await h.feedPage.completeAndReturn(); assert.equal(h.state.coinSignin.sessions[0].completedRounds, 0);
  await feedSeconds(h, 1); assert.equal(h.feedPage.data.complete, true);
  await h.feedPage.completeAndReturn(); await settle();
  assert.equal(h.page.data.countdown, 37); assert.equal(h.page.data.session.completedRounds, 1);
});

for (const lostFeedStep of ['before', 'after']) test(`independent feed confirmation with a response lost ${lostFeedStep} commit retries without replay or double credit`, async t => {
  const h = fixture(t, { config: { ...fallbackConfig, feedDisplaySeconds: 5 }, lostFeedStep }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  await h.feedPage.feedLoaded(feedEvent(h)); await feedSeconds(h, 5);
  const feed = h.feedPage;
  await feed.completeAndReturn();
  assert.equal(h.feedPage, feed); assert.match(feed.data.error, /feed response lost/);
  assert.equal(feed.data.pendingProof, true); assert.ok(h.storage[feed.proofKey()]);
  await Promise.all([feed.completeAndReturn(), feed.completeAndReturn()]); await settle();
  assert.equal(h.feedPage, null); assert.equal(h.page.data.session.completedRounds, 1);
  assert.equal(h.storage[feed.proofKey()], undefined); assert.equal(h.showAttempts.length, 2);
});

test('a failed feed navigation leaves the existing step resumable and recommendation failures do not block feed completion', async t => {
  const h = fixture(t, { config: { ...fallbackConfig, feedDisplaySeconds: 1 }, navigationFails: true }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  assert.match(h.page.data.error, /打开失败/); assert.equal(h.page.data.busy, false);
  assert.equal(h.page.currentAttempt.attempt.steps[1].type, 'feed');
  const p = fixture(t, { config: { ...fallbackConfig, feedDisplaySeconds: 1 }, productsFail: true }); await p.page.load();
  const open = p.page.openSignin(); await settle(); await p.close(20); await open;
  assert.match(p.feedPage.data.productsError, /推荐商品/);
  await p.feedPage.feedLoaded(feedEvent(p)); await feedSeconds(p, 1); await p.feedPage.completeAndReturn(); await settle();
  assert.equal(p.page.data.session.completedRounds, 1);
});

test('return navigation failure never double-confirms a completed feed step', async t => {
  const h = fixture(t, { config: { ...fallbackConfig, feedDisplaySeconds: 1 }, backFails: true }); await h.page.load();
  const opening = h.page.openSignin(); await settle(); await h.close(20); await opening;
  await h.feedPage.feedLoaded(feedEvent(h)); await feedSeconds(h, 1); await h.feedPage.completeAndReturn();
  assert.equal(h.feedPage.data.confirmed, true); assert.equal(h.state.coinSignin.sessions[0].completedRounds, 1);
  const count = h.calls.filter(c => c.action === 'step').length;
  await h.feedPage.completeAndReturn();
  assert.equal(h.calls.filter(c => c.action === 'step').length, count);
});
