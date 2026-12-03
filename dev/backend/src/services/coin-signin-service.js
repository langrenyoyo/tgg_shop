const crypto = require("node:crypto");
const { saveState } = require("../data/store");
const { exclusive } = require("./operation-lock");
const rules = require("./coin-signin-config");
const verifier = require("./signin-ad-verifier");
const diagnostics = require("./signin-ad-diagnostics");
const fail = (status, error, code = 'SIGNIN_REJECTED') => ({ ok: false, status, error, code });
const queues = new WeakMap(), activeUsers = new WeakMap();
// Keep the whole-state rollback serialized, but do not reject unrelated users.
async function queued(state, userId, operation) {
  let users = activeUsers.get(state);
  if (!users) activeUsers.set(state, users = new Set());
  if (users.has(userId)) return fail(409, '签到请求正在处理中，请稍后重试', 'SIGNIN_BUSY');
  users.add(userId);
  const previous = queues.get(state);
  const pending = (async () => { if (previous) await previous; return operation(); })();
  const tail = pending.catch(() => {});
  queues.set(state, tail);
  try { return await pending; }
  finally { users.delete(userId); if (queues.get(state) === tail) queues.delete(state); }
}
const day = now => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now));
const id = () => crypto.randomUUID();
const data = state => state.coinSignin || { sessions: [], ledger: [] };
const balance = (state, userId) => data(state).ledger.filter(entry => entry.userId === userId && entry.rewardAsset !== 'points').reduce((sum, entry) => sum + entry.coins, 0);
function unavailable(state, c, provider) {
  if (!rules.config(state).enabled) return "签到活动暂未开放";
  if (rules.validate(c)) return "签到规则或广告位尚未配置完整";
  if (!c.rewardedAdUnitId || (c.sequence.includes("interstitial") && !c.interstitialAdUnitId)) return "签到广告位尚未配置";
  if (!provider.configured()) return "广告完成验证尚未准备好，签到暂不可用";
  return "";
}
function status(state, user, now = Date.now(), provider = verifier) {
  const session = data(state).sessions.find(s => s.userId === user.id && s.date === day(now));
  const c = session?.config || rules.config(state);
  const points = c.rewardAsset === 'points';
  return { ok: true, serverNow: now, date: day(now), balanceCoins: points ? user.points : balance(state, user.id), balancePoints: user.points,
    unit: points ? "积分" : "金币", nativeAdFlow: provider === verifier && verifier.nativeMode(), config: c,
    unavailableReason: unavailable(state, c, provider),
    attempt: session && !session.claimedAt && session.attempt && !session.attempt.completed && session.attempt.expiresAt > now ? attemptView(session.attempt, c) : null,
    session: session ? { id: session.id, rounds: session.rounds, completedRounds: session.completedRounds, claimed: Boolean(session.claimedAt), claimedAt: session.claimedAt || null,
      nextAt: session.nextAt, rewardCoins: c.rewardCoins } : null };
}
function attemptView(attempt, c) {
  return { id: attempt.id, expiresAt: attempt.expiresAt, nextStep: attempt.nextStep, completed: attempt.completed,
    steps: attempt.steps.map(step => ({ id: step.id, type: step.feedFallback ? 'feed' : step.type,
      adUnitId: step.feedFallback ? c.feedAdUnitId : step.type === "rewarded" ? c.rewardedAdUnitId : c.interstitialAdUnitId,
      ...(step.feedFallback ? { durationSeconds: c.feedDisplaySeconds ?? 30 } : {}) })) };
}
async function transaction(state, fn, persist, rewardMutation) {
  return exclusive(state, async () => {
    const before = structuredClone(data(state));
    state.coinSignin ||= { sessions: [], ledger: [] };
    try { const result = await fn(); if (result.ok) await persist(); else state.coinSignin = before; return result; }
    catch (error) {
      state.coinSignin = before;
      if (rewardMutation?.entry) {
        rewardMutation.user.points -= rewardMutation.entry.points;
        state.pointLedger = state.pointLedger.filter(entry => entry !== rewardMutation.entry);
      }
      throw error;
    }
  });
}
// Dependencies are supplied only by trusted application code/tests, never request fields.
async function execute(state, user, action, input = {}, deps = {}) {
  const provider = deps.verifier || verifier, persist = deps.persist || saveState;
  if (!user || !state.users.some(u => u.id === user.id)) return fail(401, "请先登录");
  const rewardMutation = { user, entry: null };
  return queued(state, user.id, () => transaction(state, async () => {
    const now = deps.now ?? Date.now();
    const store = data(state), date = day(now);
    let s = store.sessions.find(item => item.userId === user.id && item.date === date);
    if (action === "start") {
      if (s) return status(state, user, now, provider);
      const c = structuredClone(rules.config(state)), reason = unavailable(state, c, provider);
      if (reason) return fail(503, reason);
      s = { id: id(), userId: user.id, date, config: c, rounds: crypto.randomInt(c.minRounds, c.maxRounds + 1), completedRounds: 0, nextAt: 0, attempt: null, claimedAt: null, createdAt: now };
      store.sessions.push(s);
      return status(state, user, now, provider);
    }
    if (!s || input.sessionId !== s.id) return fail(409, "签到日期或会话已变化，请刷新后继续", 'SESSION_CHANGED');
    if (action === "claim") {
      const key = `coin-signin:${user.id}:${date}`, existing = store.ledger.find(entry => entry.idempotencyKey === key);
      if (existing) {
        if (existing.sessionId !== s.id || existing.coins !== s.config.rewardCoins) return fail(409, "签到流水需核对，请联系客服");
        s.claimedAt ||= existing.createdAt;
        return status(state, user, now, provider);
      }
      if (s.claimedAt) return fail(409, "奖励流水待核对，请联系客服");
      if (s.completedRounds !== s.rounds) return fail(409, "请先完成全部签到轮次");
      if (s.config.interstitialFeedFallback && now < s.nextAt) return fail(409, '请等待本轮倒计时结束后领取积分', 'ROUND_COOLDOWN');
      const points = s.config.rewardAsset === 'points';
      const pointKey = `signin-points:${user.id}:${date}`;
      if (points && state.pointLedger.some(entry => entry.idempotencyKey === pointKey)) return fail(409, "签到积分流水需核对，请联系客服");
      const total = (points ? user.points : balance(state, user.id)) + s.config.rewardCoins;
      if (!Number.isSafeInteger(total)) return fail(409, "签到奖励余额超出范围，请联系客服");
      store.ledger.push({ id: id(), idempotencyKey: key, sessionId: s.id, userId: user.id, coins: s.config.rewardCoins, balanceAfter: total, reason: "签到固定奖励", createdAt: now });
      store.ledger.at(-1).rewardAsset = points ? 'points' : 'coins';
      if (points) {
        user.points = total;
        rewardMutation.entry = { id: id(), userId: user.id, changeType: 'signin_reward', direction: 'in', points: s.config.rewardCoins,
          balanceAfter: total, bizNo: s.id, idempotencyKey: pointKey, remark: '完成广告签到固定积分奖励', createdAt: new Date(now).toISOString() };
        state.pointLedger.unshift(rewardMutation.entry);
      }
      s.claimedAt = now;
      return status(state, user, now, provider);
    }
    if (action === "step" && s.attempt?.id === input.attemptId && s.attempt.steps.some((step, index) => step.id === input.stepId && index < s.attempt.nextStep)) {
      return { ...status(state, user, now, provider), attempt: attemptView(s.attempt, s.config) };
    }
    if (s.claimedAt || s.completedRounds >= s.rounds) return fail(409, "全部轮次已完成，请查看奖励状态");
    const reason = unavailable(state, s.config, provider);
    if (reason) return fail(503, reason);
    if (action === "round") {
      if (typeof input.idempotencyKey !== "string" || !/^[a-zA-Z0-9:_-]{8,100}$/.test(input.idempotencyKey)) return fail(400, "获取请求标识无效");
      // Native ad overlays, reloads and lost responses must not reset a verified video.
      if (provider === verifier && verifier.nativeMode() && s.attempt && !s.attempt.completed && s.attempt.expiresAt > now) {
        return { ...status(state, user, now, provider), attempt: attemptView(s.attempt, s.config) };
      }
      if (s.attempt?.key === input.idempotencyKey) {
        if (s.attempt.expiresAt <= now) return fail(409, "本轮已过期，请重新获取");
        return { ...status(state, user, now, provider), attempt: attemptView(s.attempt, s.config) };
      }
      if (now < s.nextAt) return fail(409, "请等待轮间倒计时结束", 'ROUND_COOLDOWN');
      // A new attempt discards ONLY the unfinished group, never completed rounds.
      s.attempt = { id: id(), key: input.idempotencyKey, expiresAt: now + 30 * 60000, nextStep: 0, completed: false,
        steps: s.config.sequence.map(type => ({ id: id(), type, receiptId: null })), createdAt: now };
      return { ...status(state, user, now, provider), attempt: attemptView(s.attempt, s.config) };
    }
    if (action === "begin" || action === "step" || action === 'fallback') {
      const attempt = s.attempt;
      if (!attempt || attempt.id !== input.attemptId || attempt.expiresAt <= now) return fail(409, "本轮已失效，请重新获取", 'ATTEMPT_EXPIRED');
      const index = attempt.steps.findIndex(step => step.id === input.stepId);
      if (index < 0 || index > attempt.nextStep) return fail(409, "请按顺序完成本轮广告", 'STEP_ORDER_INVALID');
      if (index < attempt.nextStep) return { ...status(state, user, now, provider), attempt: attemptView(attempt, s.config) };
      const step = attempt.steps[index];
      const native = provider === verifier && verifier.nativeMode();
      if (action === 'fallback') {
        if (!native || !s.config.interstitialFeedFallback || step.type !== 'interstitial'
          || !attempt.steps.slice(0, index).some(previous => previous.type === 'rewarded' && previous.receiptId)
          || !step.completionToken || ![step.completionToken, step.fallbackFromToken].filter(Boolean).includes(input.completionToken)
          || !['sdk_error', 'unsupported', 'timeout'].includes(input.reason)) return fail(409, '当前步骤不能切换信息流广告', 'FALLBACK_NOT_ALLOWED');
        if (!s.config.feedAdUnitId) return fail(503, '信息流广告位尚未配置', 'FEED_NOT_CONFIGURED');
        if (!step.feedFallback) {
          step.feedFallback = true;
          step.fallbackFromToken = step.completionToken;
          step.completionToken = crypto.randomBytes(24).toString('hex');
          step.beganAt = now;
        }
        return { ...status(state, user, now, provider), attempt: attemptView(attempt, s.config) };
      }
      const adType = step.feedFallback ? 'feed' : step.type;
      const adUnitId = step.feedFallback ? s.config.feedAdUnitId : step.type === 'rewarded' ? s.config.rewardedAdUnitId : s.config.interstitialAdUnitId;
      if (action === 'begin') {
        if (!native) return fail(409, '当前签到使用服务端广告验证');
        step.completionToken ||= crypto.randomBytes(24).toString('hex');
        step.beganAt ||= now;
        if (input.feedLoaded === true) {
          if (!step.feedFallback || input.completionToken !== step.completionToken) return fail(409, '信息流广告展示凭据无效', 'STEP_TOKEN_INVALID');
          step.feedBeganAt ||= now;
        }
        return { ...status(state, user, now, provider), completionToken: step.completionToken,
          diagnosticToken: diagnostics.issueToken({ userId: user.id, sessionId: s.id, attemptId: attempt.id,
            stepId: step.id, adType, adUnitId, round: s.completedRounds + 1 }, now) };
      }
      let receipt;
      try {
        if (native) {
          // SDK callbacks are client reports, not signed provider receipts.
          // Bind reports to an issued step, authenticated owner and server time.
          const report = input.nativeCompletion;
          if (!step.completionToken || input.completionToken !== step.completionToken || !Number.isFinite(step.beganAt)) return fail(409, '请完整观看当前广告后再继续', 'STEP_TOKEN_INVALID');
          const feedSeconds = s.config.feedDisplaySeconds ?? 30;
          if (step.feedFallback && (!Number.isFinite(step.feedBeganAt) || now - step.feedBeganAt < feedSeconds * 1000
            || report?.adType !== 'feed' || report?.isEnded !== true || !Number.isSafeInteger(report?.visibleMs) || report.visibleMs < feedSeconds * 1000)) return fail(409, `请在展示页完成 ${feedSeconds} 秒信息流广告展示后再继续`, 'FEED_NOT_COMPLETED');
          if (now - step.beganAt < (step.type === 'rewarded' ? 1000 : 500)) return fail(409, '请完整观看当前广告后再继续', 'STEP_TOO_EARLY');
          if (report?.closed !== true || step.type === 'rewarded' && report.isEnded !== true) return fail(409, '请完整观看当前广告后再继续', 'STEP_NOT_COMPLETED');
          receipt = { receiptId: `wx-client:${attempt.id}:${step.id}` };
        } else receipt = await provider.verify({ userId: user.id, wechatOpenid: user.wechatOpenid || user.openid || "", sessionId: s.id, attemptId: attempt.id, stepId: step.id, stepIndex: index, adUnitId, adType: step.type, startedAt: attempt.createdAt });
      }
      catch { return fail(503, "广告完成结果暂无法确认，请重试核对", 'VERIFIER_UNAVAILABLE'); }
      if (!receipt || typeof receipt.receiptId !== "string" || !receipt.receiptId.trim()) return fail(409, "尚未确认广告完整完成，请稍后核对或重新获取本轮", 'RECEIPT_MISSING');
      if (store.sessions.some(session => (session.receipts || []).includes(receipt.receiptId))) return fail(409, "广告完成凭据已使用", 'RECEIPT_REUSED');
      // Expiry/day is rechecked after a potentially slow external verification.
      const checkedAt = deps.now ?? Date.now();
      if (day(checkedAt) !== date || attempt.expiresAt <= checkedAt) return fail(409, "本轮已过期，请刷新签到状态");
      step.receiptId = receipt.receiptId;
      (s.receipts ||= []).push(receipt.receiptId);
      attempt.nextStep++;
      if (attempt.nextStep === attempt.steps.length) { attempt.completed = true; s.completedRounds++; s.nextAt = checkedAt + s.config.intervalSeconds * 1000; }
      return { ...status(state, user, checkedAt, provider), attempt: attemptView(attempt, s.config) };
    }
    return fail(400, "签到操作无效");
  }, persist, rewardMutation));
}
module.exports = { status, execute, day };
