const api = require('../../utils/api');
const { createSigninAdReporter } = require('../../utils/signin-ad-diagnostics');
const request = (path, options = {}) => api.request(path, { ...options, authRequired: true });
const id = value => typeof value === 'string' && /^[a-zA-Z0-9:_-]{1,100}$/.test(value) ? value : '';
Page({
  data: { loading: true, busy: false, error: '', unitId: '', viewKey: '', ready: false, remaining: 30, durationSeconds: 30,
    complete: false, confirmed: false, pendingProof: false, products: [], productsLoading: true, productsError: '' },
  onLoad(query = {}) {
    this.owner = wx.getStorageSync('tgg_user')?.id;
    this.context = { sessionId: id(query.sessionId), attemptId: id(query.attemptId), stepId: id(query.stepId) };
    this.elapsedMs = 0; this.version = 0;
  },
  onShow() {
    this.hidden = false; this.lastTick = Date.now(); clearInterval(this.timer);
    if (!this.sameOwner()) { this.stopAd(); this.setData({ loading: false, error: '登录账号已变化，请返回签到页重新进入' }); return; }
    if (!this.initialized) void this.load();
    else if (this.adLoaded && !this.data.ready && !this.data.error && this.data.unitId) void this.feedLoaded({ currentTarget: { dataset: { key: this.data.viewKey } } });
    this.timer = setInterval(() => this.tick(), 1000);
  },
  onHide() { this.hidden = true; this.lastTick = Date.now(); clearInterval(this.timer); },
  onUnload() {
    this.hidden = true; this.disposed = true; this.version++; clearInterval(this.timer);
    if (!this.submitted) this.report('cancel');
    this.stopAd();
  },
  sameOwner() { return this.owner && this.owner === wx.getStorageSync('tgg_user')?.id && Boolean(wx.getStorageSync('tgg_token')); },
  valid(version = this.version) { return !this.disposed && !this.hidden && version === this.version && this.sameOwner(); },
  proofKey() { return 'tgg_coin_signin_step:' + this.owner; },
  stopAd() {
    clearTimeout(this.loadTimer);
    try { this.observer?.disconnect(); } catch {}
    this.observer = null; this.visible = false;
    this.setData({ unitId: '', ready: false });
  },
  report(event, extra = {}) {
    try { this.reporter?.({ event, phase: this.data.ready ? 'active' : 'load', elapsedMs: Math.max(0, Date.now() - (this.startedAt || Date.now())), ...extra }); } catch {}
  },
  async load() {
    if (this.data.busy || !this.sameOwner()) return;
    const version = ++this.version;
    this.stopAd(); this.initialized = false; this.adLoaded = false; this.elapsedMs = 0; this.pendingCompletion = null;
    this.setData({ loading: true, error: '', complete: false, pendingProof: false, remaining: 30 });
    void this.loadProducts();
    try {
      if (Object.values(this.context).some(value => !value)) throw new Error('签到步骤无效，请返回签到页重新进入');
      const status = await request('/api/coin-signin/status');
      if (!this.valid(version)) return;
      const step = status.attempt?.steps[status.attempt.nextStep];
      if (!status.nativeAdFlow || status.session?.id !== this.context.sessionId || status.attempt?.id !== this.context.attemptId
        || step?.id !== this.context.stepId || step.type !== 'feed') throw new Error('本轮步骤已变化或过期，请返回签到页查看最新进度');
      if (status.unavailableReason) throw new Error(status.unavailableReason);
      const seconds = step.durationSeconds;
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 300 || !step.adUnitId) throw new Error('信息流广告配置无效，请返回签到页重试');
      const began = await request('/api/coin-signin/begin', { method: 'POST', data: this.context });
      if (!this.valid(version)) return;
      this.completionToken = began.completionToken;
      this.expiresAt = status.attempt.expiresAt;
      this.serverOffset = status.serverNow - Date.now();
      this.startedAt = Date.now();
      if (typeof createSigninAdReporter === 'function') this.reporter = createSigninAdReporter(began.diagnosticToken, this.owner);
      this.initialized = true;
      this.report('created'); this.report('load_start');
      const key = this.context.stepId + ':' + Date.now() + ':' + version;
      this.loadTimer = setTimeout(() => {
        if (this.disposed || version !== this.version || this.data.ready) return;
        this.report('timeout'); this.stopAd(); this.setData({ error: '信息流广告加载超时，请重试，已完成视频保留' });
      }, 15000);
      this.setData({ unitId: step.adUnitId, viewKey: key, durationSeconds: seconds, remaining: seconds, loading: false }, () => {
        if (this.disposed || version !== this.version) return;
        try {
          if (!wx.createIntersectionObserver) throw new Error('unsupported');
          this.observer = wx.createIntersectionObserver(this, { thresholds: [0, 0.5, 1] });
          this.observer.relativeToViewport().observe('#signinFeedAd', entry => {
            if (this.disposed || version !== this.version) return;
            this.visible = entry.intersectionRatio >= 0.5; this.lastTick = Date.now();
          });
        } catch { this.stopAd(); this.setData({ error: '无法确认广告展示，请更新微信后重试' }); }
      });
    } catch (error) {
      if (this.valid(version)) { this.stopAd(); this.setData({ error: error.message, loading: false }); }
    } finally { if (this.valid(version)) this.setData({ loading: false }); }
  },
  async loadProducts() {
    const version = this.version;
    this.setData({ productsLoading: true, productsError: '' });
    try {
      const home = await api.request('/api/home');
      if (this.disposed || version !== this.version || !this.sameOwner()) return;
      const products = (Array.isArray(home.recommendProducts) ? home.recommendProducts : []).filter(p => p?.id && p.name).slice(0, 4).map(p => ({
        id: p.id, name: p.name, image: api.resolveAssetUrl ? api.resolveAssetUrl(p.image || '') : p.image || '',
        priceLabel: p.purePointsOnly ? '纯积分兑换' : p.membershipGiftDays > 0 ? '活动价' : '会员价',
        price: p.purePointsOnly ? (p.pointsPriceText || String(p.pointsPrice ?? '')) + ' 积分'
          : p.cashPriceText ? '¥' + p.cashPriceText : Number.isFinite(Number(p.cashPrice)) && p.cashPrice != null ? '¥' + Number(p.cashPrice).toFixed(2).replace(/\.00$/, '') : ''
      }));
      this.setData({ products });
    } catch { if (!this.disposed && version === this.version) this.setData({ productsError: '推荐商品暂时无法加载' }); }
    finally { if (!this.disposed && version === this.version) this.setData({ productsLoading: false }); }
  },
  async feedLoaded(event) {
    if (!this.valid() || event.currentTarget.dataset.key !== this.data.viewKey || this.data.ready || this.confirmingLoad) return;
    const version = this.version;
    this.adLoaded = true;
    this.confirmingLoad = true; clearTimeout(this.loadTimer); this.report('load_success');
    try {
      await request('/api/coin-signin/begin', { method: 'POST', data: { ...this.context, completionToken: this.completionToken, feedLoaded: true } });
      if (!this.valid(version) || !this.data.unitId) return;
      this.lastTick = Date.now(); this.setData({ ready: true, error: '' }); this.report('show_success');
    } catch (error) { if (this.valid(version)) { this.stopAd(); this.setData({ error: error.message }); } }
    finally { this.confirmingLoad = false; }
  },
  feedError(event) {
    if (!this.valid() || event.currentTarget.dataset.key !== this.data.viewKey || this.submitted) return;
    const code = Number(event.detail?.errCode);
    this.report('error', { errCode: Number.isSafeInteger(code) ? code : null });
    this.stopAd(); this.setData({ complete: false, error: '信息流广告暂时无法展示，请重试，已完成的视频保留' });
  },
  tick() {
    if (!this.sameOwner()) { this.stopAd(); clearInterval(this.timer); this.setData({ complete: false, error: '登录账号已变化，请返回签到页重新进入' }); return; }
    const now = Date.now(), delta = Math.max(0, Math.min(1500, now - (this.lastTick || now)));
    this.lastTick = now;
    if (!this.valid() || !this.data.ready || this.data.error || this.data.complete || this.submitted) return;
    if (now + (this.serverOffset || 0) >= this.expiresAt) { this.stopAd(); this.setData({ error: '本轮已过期，请返回签到页重新开始' }); return; }
    if (!this.visible) return;
    this.elapsedMs += delta;
    const remaining = Math.max(0, Math.ceil((this.data.durationSeconds * 1000 - this.elapsedMs) / 1000));
    this.setData({ remaining, complete: remaining === 0 });
    // Completion stays local until an explicit tap on the return button.
  },
  async completeAndReturn() {
    if (this.data.busy || !this.valid()) return;
    if (this.submitted) return this.returnToSignin();
    if (!this.data.complete || this.data.remaining > 0 || (!this.pendingCompletion && (!this.data.ready || this.data.error))) return;
    const version = this.version;
    this.setData({ busy: true, error: '' });
    try {
      if (!this.pendingCompletion) {
        this.report('close', { isEnded: true });
        this.pendingCompletion = { ...this.context, completionToken: this.completionToken,
          nativeCompletion: { closed: true, isEnded: true, adType: 'feed', visibleMs: Math.floor(this.elapsedMs) } };
      }
      wx.setStorageSync(this.proofKey(), this.pendingCompletion);
      this.setData({ pendingProof: true });
      await request('/api/coin-signin/step', { method: 'POST', data: this.pendingCompletion });
      if (!this.valid(version)) return;
      wx.removeStorageSync(this.proofKey()); this.submitted = true;
      this.stopAd(); this.setData({ confirmed: true, busy: false, pendingProof: false });
      this.returnToSignin();
    } catch (error) { if (this.valid(version)) this.setData({ error: error.message || '完成结果待确认，请重试', busy: false }); }
    finally { if (this.valid(version)) this.setData({ busy: false }); }
  },
  returnToSignin() {
    wx.navigateBack({ delta: 1, fail: () => {
      this.setData({ error: '本轮已核对完成，请点击重试返回', busy: false });
    } });
  },
  openProduct(event) {
    const product = this.data.products.find(p => p.id === event.currentTarget.dataset.id);
    if (!product || this.data.busy || !this.sameOwner()) return;
    wx.navigateTo({ url: '/pages/product/index?id=' + encodeURIComponent(product.id) });
  }
});
