const { request: apiRequest } = require("../../utils/api");
const request = (path, options = {}) => apiRequest(path, { ...options, authRequired: true });
const { showSigninAd, getSigninAdRetryAt } = require("../../utils/signin-ad");
const { createSigninAdReporter } = require('../../utils/signin-ad-diagnostics');
const makeKey = () => "signin:" + Date.now() + ":" + Math.random().toString(36).slice(2);
Page({
  data: { loading: true, busy: false, error: "", needLogin: false, unavailableReason: "", session: null, config: {}, balanceCoins: 0, sheet: "", countdown: 0, adRetryCountdown: 0, dots: [], pendingStep: false, adLabel: "", nativeAdFlow: false, stepProgress: "", autoResumeInterstitial: false,
    feedUnitId: '', feedViewKey: '', feedRemaining: 30, feedReady: false },
  onShow() {
    const owner = wx.getStorageSync("tgg_user")?.id;
    const returningFromAd = this.adLifecycleHidden && owner === this.owner && Boolean(wx.getStorageSync("tgg_token"));
    if (owner !== this.owner) { this.currentAttempt = null; this.autoResumeAttemptId = null; this.userInitiatedAttemptId = null; this.adRetryAt = 0; }
    this.hidden = false; this.adLifecycleHidden = false; this.owner = owner; clearInterval(this.timer);
    // An ad's own hide/show cycle must not cancel or reload the active callback chain.
    if (!returningFromAd || !this.data.busy) {
      const restored = this.load(returningFromAd), version = this.version;
      if (returningFromAd) restored.then(() => {
        const attempt = this.currentAttempt?.attempt;
        if (this.valid(version, owner) && !this.data.error && !this.data.pendingStep && attempt
          && (attempt.steps[attempt.nextStep]?.type === 'interstitial' || this.userInitiatedAttemptId === attempt.id)) this.prepareEntry(true);
      });
    }
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() {
    this.feedTask?.cancel();
    if (this.data.nativeAdFlow && this.adTask && !this.disposed) {
      this.hidden = true; this.adLifecycleHidden = true; clearInterval(this.timer); return;
    }
    this.hidden = true; this.version = (this.version || 0) + 1; clearInterval(this.timer); this.adTask?.cancel();
    this.roundKey = null;
    this.autoResumeAttemptId = null;
    this.userInitiatedAttemptId = null;
    if (!this.data.nativeAdFlow) wx.removeStorageSync(this.storageKey());
    this.currentAttempt = null;
    this.setData({ busy: false, pendingStep: false });
  },
  onUnload() { this.disposed = true; this.onHide(); },
  valid(version, owner) { return !this.disposed && (!this.hidden || this.adLifecycleHidden) && version === this.version && owner === this.owner && owner === wx.getStorageSync("tgg_user")?.id && Boolean(wx.getStorageSync("tgg_token")); },
  currentView(version, owner) { return !this.disposed && !this.hidden && version === this.version && owner === this.owner; },
  handleLoginRequired(error, version, owner) {
    const currentOwner = wx.getStorageSync("tgg_user")?.id;
    if (error.statusCode !== 401 || !this.currentView(version, owner) || (currentOwner && currentOwner !== owner)) return false;
    this.adTask?.cancel(); this.adTask = null; this.roundKey = null; this.currentAttempt = null; this.autoResumeAttemptId = null; this.userInitiatedAttemptId = null; this.adRetryAt = 0;
    wx.removeStorageSync(this.storageKey());
    wx.disableAlertBeforeUnload?.();
    this.setData({ loading: false, busy: false, needLogin: true, error: "登录已失效，请重新登录后继续签到", session: null, config: {}, balanceCoins: 0,
      sheet: "", pendingStep: false, adLabel: "", dots: [], countdown: 0, adRetryCountdown: 0, unavailableReason: "", stepProgress: "", autoResumeInterstitial: false });
    return true;
  },
  storageKey() { return "tgg_coin_signin_step:" + this.owner; },
  apply(status) {
    this.offset = status.serverNow - Date.now();
    const pending = wx.getStorageSync(this.storageKey());
    const session = status.session;
    const hasAttempt = Object.prototype.hasOwnProperty.call(status, 'attempt');
    if (status.nativeAdFlow && hasAttempt) this.currentAttempt = status.attempt ? status : null;
    const attempt = this.currentAttempt && session && this.currentAttempt.session.id === session.id ? this.currentAttempt.attempt : null;
    const next = attempt && !attempt.completed ? attempt.steps[attempt.nextStep] : null;
    const stepProgress = attempt && !attempt.completed ? `本轮已完成 ${attempt.nextStep}/${attempt.steps.length} 步${next ? '，下一步：' + (next.type === 'feed' ? '30 秒信息流广告' : next.type === 'interstitial' ? '插屏广告' : '激励视频') : ''}；完成全部步骤才计为一轮。` : '';
    const pendingStep = Boolean(pending && session && pending.sessionId === session.id && !session.claimed && session.completedRounds < session.rounds
      && (!status.nativeAdFlow || !hasAttempt || status.attempt && pending.attemptId === status.attempt.id));
    if (pending && !pendingStep) wx.removeStorageSync(this.storageKey());
    this.setData({ session, config: status.config, balanceCoins: status.balanceCoins, nativeAdFlow: status.nativeAdFlow === true, unavailableReason: status.unavailableReason, pendingStep, stepProgress,
      autoResumeInterstitial: Boolean(next?.type === 'interstitial' && this.autoResumeAttemptId === attempt.id),
      dots: Array.from({ length: session?.rounds || 0 }, (_, i) => ({ number: i + 1, done: i < session.completedRounds })) });
    this.tick();
    if (session && !session.claimed) wx.enableAlertBeforeUnload?.({ message: "已完成轮数保留，本轮步骤在有效期内可继续" });
    else wx.disableAlertBeforeUnload?.();
  },
  tick() {
    this.tickFeedAd();
    const previousRetry = this.data.adRetryCountdown;
    this.setData({ countdown: Math.max(0, Math.ceil(((this.data.session?.nextAt || 0) - Date.now() - (this.offset || 0)) / 1000)),
      adRetryCountdown: Math.max(0, Math.ceil(((this.adRetryAt || 0) - Date.now()) / 1000)) });
    if (previousRetry > 0 && !this.data.adRetryCountdown && this.data.autoResumeInterstitial && !this.data.busy && !this.hidden && !this.disposed
      && this.data.sheet !== 'exit' && !this.data.countdown && this.data.nativeAdFlow && !this.data.needLogin && !this.data.unavailableReason) {
      this.prepareEntry(true); return;
    }
  },
  async load(preserveRound = false) {
    if (preserveRound !== true) this.userInitiatedAttemptId = null;
    const version = this.version = (this.version || 0) + 1, owner = this.owner;
    this.setData({ loading: true, busy: false, error: "", session: null, sheet: "", pendingStep: false, balanceCoins: 0, config: {}, needLogin: false });
    if (!owner || !wx.getStorageSync("tgg_token")) { this.setData({ loading: false, needLogin: true, error: "请登录后签到" }); return; }
    try { const status = await request("/api/coin-signin/status"); if (this.valid(version, owner)) this.apply(status); }
    catch (error) { if (!this.handleLoginRequired(error, version, owner) && this.valid(version, owner)) this.setData({ error: error.message }); }
    finally { if (!this.disposed && version === this.version) this.setData({ loading: false }); }
    // Entry and refresh only restore progress. Ads begin after an explicit sign-in tap.
  },
  login() { wx.navigateTo({ url: "/pages/login/index" }); },
  async openSignin() {
    if (this.data.loading || this.data.busy || (this.data.error && !this.data.nativeAdFlow) || this.data.session?.claimed || this.data.adRetryCountdown) return;
    if (!this.data.session && this.data.unavailableReason) return;
    if (this.data.nativeAdFlow) {
      if (this.data.countdown) return;
      if (this.data.pendingStep) return this.retryVerification();
      if (this.data.session?.completedRounds >= this.data.session?.rounds) return this.claim();
      return this.prepareEntry(false);
    }
    await this.perform(async () => {
      const result = await request("/api/coin-signin/start", { method: "POST", data: {} });
      return { result, sheet: "progress" };
    });
  },
  async prepareEntry(entryOnly = true) {
    if (this.data.busy || this.data.countdown || this.data.adRetryCountdown || this.data.unavailableReason) return;
    if (this.data.pendingStep) return this.retryVerification(entryOnly);
    await this.perform(async alive => {
      let result;
      if (this.currentAttempt && this.currentAttempt.session.id === this.data.session?.id && !this.currentAttempt.attempt.completed
        && this.currentAttempt.attempt.expiresAt > Date.now() + (this.offset || 0)) result = this.currentAttempt;
      else {
        result = await request('/api/coin-signin/start', { method: 'POST', data: {} });
        if (!alive() || result.session.claimed || result.session.completedRounds >= result.session.rounds) return { result, sheet: '' };
        this.apply(result);
        if (this.data.countdown) return { result, sheet: '' };
        this.roundKey ||= makeKey();
        result = await request('/api/coin-signin/round', { method: 'POST', data: { sessionId: result.session.id, idempotencyKey: this.roundKey } });
        if (!alive()) return;
        this.roundKey = null;
      }
      if (!entryOnly) this.userInitiatedAttemptId = result.attempt.id;
      return this.playAttempt(result, alive, entryOnly);
    });
  },
  async perform(operation) {
    if (this.data.busy || !this.valid(this.version, this.owner)) return;
    const version = this.version, owner = this.owner;
    const alive = () => this.valid(version, owner);
    this.setData({ busy: true, error: "" });
    try { const value = await operation(alive); if (alive() && value) { this.apply(value.result); this.setData({ sheet: value.result.session?.claimed ? "success" : value.sheet ?? "progress" }); } }
    catch (error) {
      if (!this.handleLoginRequired(error, version, owner) && alive()) {
        if (error.retryAfterSeconds > 0) this.adRetryAt = Date.now() + error.retryAfterSeconds * 1000;
        this.setData({ error: error.message, sheet: this.data.pendingStep ? "verify" : "progress" });
        this.tick();
      }
    }
    finally { if (alive()) this.setData({ busy: false, adLabel: "" }); }
  },
  async getRound() {
    if (!this.data.session || this.data.busy || this.data.countdown || this.data.adRetryCountdown || this.data.pendingStep || this.data.unavailableReason) return;
    if (this.data.nativeAdFlow) return this.prepareEntry(false);
    await this.perform(async alive => {
      const sessionId = this.data.session.id;
      this.roundKey ||= makeKey();
      let result = await request("/api/coin-signin/round", { method: "POST", data: { sessionId, idempotencyKey: this.roundKey } });
      if (!alive()) return;
      this.roundKey = null;
      return this.playAttempt(result, alive);
    });
  },
  async playAttempt(result, alive, entryOnly = false) {
    while (!result.attempt.completed) {
      if (!alive()) return;
      const step = result.attempt.steps[result.attempt.nextStep];
      this.currentAttempt = result;
      if (this.data.nativeAdFlow && entryOnly && step.type === 'rewarded' && this.userInitiatedAttemptId !== result.attempt.id) {
        this.currentAttempt = result;
        return { result, sheet: '' };
      }
      this.apply(result);
      if (this.hidden || this.data.sheet === 'exit') return { result, sheet: '' };
      if (this.data.nativeAdFlow && step.type === 'interstitial' && !result.config.interstitialFeedFallback) {
        this.autoResumeAttemptId = result.attempt.id;
        this.setData({ autoResumeInterstitial: true });
        const retryAt = typeof getSigninAdRetryAt === 'function' ? getSigninAdRetryAt(step) : 0;
        if (retryAt > Date.now()) {
          this.adRetryAt = retryAt; this.setData({ error: '' }); this.tick();
          return { result, sheet: 'progress' };
        }
      }
      let completionToken, reporter;
      if (this.data.nativeAdFlow) {
        const started = await request('/api/coin-signin/begin', { method: 'POST', data: { sessionId: result.session.id, attemptId: result.attempt.id, stepId: step.id } });
        if (!alive()) return;
        // A lost fallback response may already have changed this issued step to feed.
        if (started.attempt?.steps[started.attempt.nextStep]?.type !== step.type) { result = started; continue; }
        completionToken = started.completionToken;
        if (typeof createSigninAdReporter === 'function') reporter = createSigninAdReporter(started.diagnosticToken, this.owner);
      }
      this.setData({ adLabel: `本轮第 ${result.attempt.nextStep + 1}/${result.attempt.steps.length} 步 · ${step.type === 'feed' ? '信息流广告' : step.type === "rewarded" ? "激励视频" : "插屏广告"}` });
      let nativeCompletion;
      if (step.type === 'feed') {
        nativeCompletion = await this.showFeedAd(step, { sessionId: result.session.id, attemptId: result.attempt.id, stepId: step.id, completionToken }, alive, reporter);
      } else {
        const adTask = this.adTask = showSigninAd(step, reporter);
        try { nativeCompletion = await adTask.promise; }
        catch (error) {
          if (alive() && step.type === 'interstitial' && result.config.interstitialFeedFallback && error.fallbackReason) {
            result = await request('/api/coin-signin/fallback', { method: 'POST', data: { sessionId: result.session.id,
              attemptId: result.attempt.id, stepId: step.id, completionToken, reason: error.fallbackReason } });
            if (!alive()) return;
            this.autoResumeAttemptId = null; this.adRetryAt = 0;
            this.setData({ error: '', autoResumeInterstitial: false, adRetryCountdown: 0 });
            this.apply(result); continue;
          }
          throw error;
        }
        finally { if (this.adTask === adTask) this.adTask = null; }
      }
      if (!alive()) return;
      const pending = { sessionId: result.session.id, attemptId: result.attempt.id, stepId: step.id,
        ...(this.data.nativeAdFlow ? { completionToken, nativeCompletion } : {}) };
      wx.setStorageSync(this.storageKey(), pending);
      this.setData({ pendingStep: true });
      result = await request("/api/coin-signin/step", { method: "POST", data: pending });
      if (!alive()) return;
      this.currentAttempt = result;
      wx.removeStorageSync(this.storageKey()); this.setData({ pendingStep: false });
      this.apply(result);
    }
    this.autoResumeAttemptId = null; this.userInitiatedAttemptId = null; this.adRetryAt = 0; this.setData({ autoResumeInterstitial: false, stepProgress: '' });
    return { result, sheet: this.data.nativeAdFlow && result.session.completedRounds < result.session.rounds ? '' : "progress" };
  },
  showFeedAd(step, context, alive, reporter) {
    return new Promise((resolve, reject) => {
      const started = Date.now(), key = makeKey();
      const report = (event, extra = {}) => { try { reporter?.({ event, phase: task.ready ? 'active' : 'load', elapsedMs: Math.max(0, Date.now() - started), ...extra }); } catch {} };
      const finish = (error, value) => {
        if (this.feedTask !== task) return;
        clearTimeout(task.timeout);
        try { task.observer?.disconnect(); } catch { /* Cleanup must not leave the sign-in operation pending. */ }
        this.feedTask = null;
        this.setData({ feedUnitId: '', feedReady: false, feedRemaining: 30 });
        error ? reject(error) : resolve(value);
      };
      const task = this.feedTask = { key, context, alive, ready: false, loading: false, visible: !wx.createIntersectionObserver,
        elapsedMs: 0, lastTick: Date.now(), report, finish,
        cancel: () => { report('cancel'); finish(new Error('信息流展示已暂停，已完成的视频保留，继续后重新展示 30 秒')); } };
      report('created'); report('load_start');
      task.timeout = setTimeout(() => { report('timeout'); finish(new Error('信息流广告加载超时，请稍后重试，已完成视频保留')); }, 15000);
      this.setData({ sheet: 'feed', feedUnitId: step.adUnitId, feedViewKey: key, feedRemaining: 30, feedReady: false }, () => {
        if (this.feedTask !== task || !wx.createIntersectionObserver) return;
        try {
          task.observer = wx.createIntersectionObserver(this, { thresholds: [0, 0.5, 1] });
          task.observer.relativeToViewport().observe('#signinFeedAd', entry => {
            if (this.feedTask !== task) return;
            task.visible = entry.intersectionRatio >= 0.5; task.lastTick = Date.now();
          });
        } catch { task.visible = false; task.finish(new Error('无法确认信息流广告展示，请更新微信后重试')); }
      });
    });
  },
  async feedLoaded(event) {
    const task = this.feedTask;
    if (!task || task.key !== event.currentTarget.dataset.key || task.ready || task.loading || !task.alive()) return;
    task.loading = true; clearTimeout(task.timeout); task.report('load_success');
    try {
      await request('/api/coin-signin/begin', { method: 'POST', data: { ...task.context, feedLoaded: true } });
      if (this.feedTask !== task || !task.alive()) return;
      task.ready = true; task.lastTick = Date.now(); task.report('show_success');
      this.setData({ feedReady: true });
    } catch (error) { task.finish(error); }
  },
  feedError(event) {
    const task = this.feedTask;
    if (!task || task.key !== event.currentTarget.dataset.key) return;
    const code = Number(event.detail?.errCode);
    task.report('error', { errCode: Number.isSafeInteger(code) ? code : null });
    task.finish(new Error('信息流广告暂时无法展示，请稍后重试，已完成的视频保留'));
  },
  tickFeedAd() {
    const task = this.feedTask;
    if (!task) return;
    if (!task.alive()) { task.cancel(); return; }
    const now = Date.now(), delta = Math.max(0, Math.min(1500, now - task.lastTick));
    task.lastTick = now;
    if (!task.ready || !task.visible || this.hidden || this.data.sheet !== 'feed') return;
    task.elapsedMs += delta;
    this.setData({ feedRemaining: Math.max(0, Math.ceil((30000 - task.elapsedMs) / 1000)) });
    if (task.elapsedMs >= 30000) {
      task.report('close', { isEnded: true });
      task.finish(null, { closed: true, isEnded: true, adType: 'feed', visibleMs: task.elapsedMs });
    }
  },
  pauseFeed() { this.feedTask?.cancel(); },
  async retryVerification(entryOnly = false) {
    await this.perform(async alive => {
      const pending = wx.getStorageSync(this.storageKey());
      if (!pending || pending.sessionId !== this.data.session?.id) throw new Error("签到状态已变化，请刷新");
      const result = await request("/api/coin-signin/step", { method: "POST", data: pending });
      if (!alive()) return;
      wx.removeStorageSync(this.storageKey()); this.setData({ pendingStep: false });
      this.currentAttempt = result;
      if (entryOnly !== true) this.userInitiatedAttemptId = result.attempt.id;
      return this.playAttempt(result, alive, entryOnly === true);
    });
  },
  async claim() {
    if (!this.data.session || this.data.session.completedRounds !== this.data.session.rounds || this.data.session.claimed) return;
    await this.perform(async () => {
      this.setData({ sheet: "claiming" });
      try { return { result: await request("/api/coin-signin/claim", { method: "POST", data: { sessionId: this.data.session.id } }) }; }
      catch (error) { if (error.statusCode === 401) throw error; throw new Error("奖励结果待确认，请刷新查询；未到账时可再次点击完成签到，不会重复发放"); }
    });
  },
  exit() {
    if (this.data.session && !this.data.session.claimed) this.setData({ previousSheet: this.data.sheet, sheet: "exit" });
    else this.setData({ sheet: "" });
  },
  cancelExit() {
    this.setData({ sheet: this.data.previousSheet || "progress" });
    if (this.data.autoResumeInterstitial && !this.data.adRetryCountdown && !this.data.countdown) this.prepareEntry(true);
  },
  confirmExit() {
    this.version = (this.version || 0) + 1; this.adTask?.cancel(); this.roundKey = null;
    this.currentAttempt = null; this.autoResumeAttemptId = null; this.userInitiatedAttemptId = null; this.adRetryAt = 0;
    if (!this.data.nativeAdFlow) wx.removeStorageSync(this.storageKey());
    this.setData({ sheet: "", busy: false, pendingStep: this.data.nativeAdFlow && Boolean(wx.getStorageSync(this.storageKey())), error: "", adLabel: "", adRetryCountdown: 0,
      autoResumeInterstitial: false, stepProgress: this.data.nativeAdFlow ? this.data.stepProgress : '' });
  },
  closeSuccess() { this.setData({ sheet: "" }); },
  adError(e) { this.setData(e.currentTarget.dataset.kind === "feed" ? { feedFailed: true } : { bannerFailed: true }); },
  noop() {}
});
