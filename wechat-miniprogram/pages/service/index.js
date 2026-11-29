const { request, getBaseUrl } = require("../../utils/api");
const TITLES = { payments: "支付记录", ranking: "积分排行榜", pointExchange: "积分换余额", withdraw: "提现", customerService: "在线客服", feedback: "意见反馈", business: "商务合作", recruiting: "代理申请", pickupSite: "自提点" };
const WITHDRAWAL_STATUSES = { pending_review: "审核中", approved: "审核通过，待提交", processing: "处理中", success: "已到账", failed: "提现失败", rejected: "已驳回", cancelled: "已撤销" };
const WITHDRAWAL_ARRIVAL_NOTICE = "提交申请后预计 1 个工作日内到账（含审核及渠道处理时间），周末及法定节假日顺延。";
function minimumWithdrawalAmount(feeRate) {
  let low = 10, high = Math.ceil(10 / (1 - feeRate));
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (mid - Math.round(mid * feeRate) >= 10) high = mid;
    else low = mid + 1;
  }
  return (low / 100).toFixed(2);
}
function supplementalWithdrawalNotice(value) {
  // Core rules are shown once, from the effective policy, above the amount input.
  return String(value || "").split(/\r?\n|[。；;]/).map(line => line.trim()).filter(line => line && !/额度|限额|上限|单笔|最低|金额须符合|每日|每天|日累计|全天|24\s*小时|手续费|到账时间|工作日|分钟内到账|审核通过后由支付渠道处理|实际金额以到账记录|提交页面展示预计到账|收款至已授权的微信账户|提现失败.*退回|审核驳回.*退回/.test(line));
}
Page({
  data: { type: "payments", title: "支付记录", rows: [], balance: 0, points: 0, config: {}, exchangeAmount: "", exchangePreview: "0.00", exchangePointsError: "", exchangeEnabled: false, withdrawRules: {}, withdrawNoticeLines: [], withdrawPreview: null, noWithdrawableBalance: false, withdrawAmountError: "", authorizationStatus: "none", authorizationExpiresAt: "", loading: true, error: "", needLogin: false, submitting: false },
  onLoad(query) { this.type = query.type || "payments"; this.setData({ type: this.type, title: TITLES[this.type] || "用户服务" }); this.load(); },
  onHide() {
    this.wasHidden = true;
    if (this.type === "withdraw") {
      this.loadVersion = (this.loadVersion || 0) + 1;
      this.setData({ authorizationStatus: "unknown", submitting: false });
    }
  },
  onShow() {
    if (this.type === "withdraw" && this.wasHidden) {
      this.wasHidden = false;
      return this.load();
    }
  },
  onUnload() { this.disposed = true; this.loadVersion = (this.loadVersion || 0) + 1; },
  currentOwner() { return wx.getStorageSync?.("tgg_user")?.id || ""; },
  async load() {
    const version = this.loadVersion = (this.loadVersion || 0) + 1;
    const owner = this.currentOwner();
    const current = () => !this.disposed && version === this.loadVersion && owner === this.currentOwner();
    this.setData({ loading: true, error: "", needLogin: false, ...(this.type === "withdraw" ? { authorizationStatus: "unknown", authorizationExpiresAt: "", balance: 0, rows: [], withdrawPreview: null } : {}) });
    try {
      if (this.type === "payments") this.setData({ rows: await request("/api/payments") });
      else if (this.type === "ranking") this.setData({ rows: (await request("/api/ranking")).rows || [] });
      else if (this.type === "pointExchange") {
        const [user, config] = await Promise.all([request("/api/me"), request("/api/config")]);
        const rate = Number(config.pointBalanceExchangeRate || 0.1);
        const minimum = Number(config.pointBalanceExchangeMinPoints || 100);
        this.exchangeContext = { rate, minimum, points: Number(user.points || 0) };
        this.setData({ points: Number(user.points || 0), config, exchangeEnabled: config.pointBalanceExchangeEnabled === true,
          exchangeAmount: "", exchangePreview: "0.00", exchangePointsError: this.exchangeError(this.data.exchangeAmount) });
      } else if (this.type === "withdraw") {
        const [user, config, rows, authorization] = await Promise.all([request("/api/me"), request("/api/config"), request("/api/withdrawals"),
          request("/api/withdrawals/authorization").catch(loadError => ({ status: "unknown", required: true, loadError }))]);
        if (!current()) return;
        if (owner && user.id !== owner) throw new Error("账号信息已变化，请重新登录");
        const maxAmount = Number(config.withdrawChannelMaxAmount ?? config.withdrawMaxAmount);
        const safeRows = (Array.isArray(rows) ? rows : []).map(item => ({ ...item, statusText: WITHDRAWAL_STATUSES[item.status] || "状态待核对" }));
        const balance = Number(user.withdrawableBalance || 0);
        const feeRate = Number(config.withdrawFeeRate);
        if (!Number.isFinite(feeRate) || feeRate < 0 || feeRate >= 1) throw new Error("提现手续费配置无效，请刷新后重试");
        if (!Number.isFinite(maxAmount) || maxAmount <= 0) throw new Error("提现额度配置无效，请刷新后重试");
        this.withdrawContext = { maxAmount, balance, feeRate };
        this.setData({
          balance,
          config,
          withdrawRules: {
            minAmount: minimumWithdrawalAmount(feeRate),
            maxAmount,
            feePercent: Math.round(feeRate * 10000) / 100,
            arrivalNotice: config.withdrawArrivalNotice || WITHDRAWAL_ARRIVAL_NOTICE
          },
          withdrawNoticeLines: supplementalWithdrawalNotice(config.withdrawNotice),
          withdrawPreview: this.previewWithdrawal(this.data.amount),
          noWithdrawableBalance: balance <= 0,
          authorizationStatus: authorization.status || "none",
          authorizationRequired: authorization.required !== false,
          authorizationExpiresAt: authorization.expiresAt || "",
          authorizationMethod: authorization.method || "native",
          error: authorization.loadError?.message || "",
          needLogin: authorization.loadError?.statusCode === 401,
          withdrawAmountError: this.amountError(this.data.amount),
          rows: safeRows
        });
      }
      else if (this.type === "pickupSite") this.setData({ rows: await request("/api/pickup-sites") });
      else this.setData({ rows: (await request("/api/tickets")).filter(item => item.type === this.type || (this.type === "customerService" && item.type === "customer_service")) });
    } catch (error) {
      if (!this.disposed && version === this.loadVersion) this.setData({ error: error.message || "加载失败，请重试", needLogin: error.statusCode === 401 });
    } finally { if (!this.disposed && version === this.loadVersion) this.setData({ loading: false }); }
  },
  login() { wx.navigateTo({ url: "/pages/login/index" }); },
  async authorizeWechat() {
    if (this.disposed || this.data.submitting || this.data.loading || this.data.error || this.data.authorizationStatus === "active") return;
    const owner = this.currentOwner();
    if (!owner) return this.login();
    if (this.authorizing) return;
    const version = this.loadVersion;
    let jumped = false;
    this.authorizing = true;
    this.setData({ submitting: true });
    try {
      const result = await request("/api/withdrawals/authorization", { method: "POST", data: {} });
      if (this.disposed || owner !== this.currentOwner() || version !== this.loadVersion) return;
      if (result.status === "active") return;
      if (result.method === "urlScheme") {
        if (!/^weixin:\/\/dl\/business\/\?t=[a-zA-Z0-9_%+\-=]+$/.test(result.scheme || "") || result.scheme.length > 4096
          || !Number.isSafeInteger(result.expireTime) || result.expireTime < -1
          || (result.expireTime !== -1 && result.expireTime * 1000 <= Date.now())) throw new Error("授权链接无效或已过期，请重新获取");
        // URL Scheme is for external browsers. Android needs this H5 bridge.
        // The fragment is not sent to the web server, so the ticket stays out of access logs.
        const link = `${getBaseUrl()}/user/withdrawal-authorization.html#${encodeURIComponent(JSON.stringify({ scheme: result.scheme, expireTime: result.expireTime }))}`;
        await new Promise((resolve, reject) => wx.setClipboardData({ data: link, success: resolve, fail: reject }));
        if (this.disposed || owner !== this.currentOwner() || version !== this.loadVersion) return;
        wx.showModal({ title: "授权链接已复制", content: "请打开手机系统浏览器，粘贴链接后点击“打开微信授权”。完成后返回本小程序，点击“刷新授权状态”。链接仅供本人使用。", showCancel: false });
        return;
      }
      if (result.method === "miniProgram") {
        if (!/^wx[a-zA-Z0-9]{16}$/.test(result.appId || "") || !result.path || /^[a-z]+:\/\//i.test(result.path)) throw new Error("授权页面信息不完整，请刷新后重试");
        if (typeof wx.navigateToMiniProgram !== "function") throw new Error("当前微信版本不支持，请升级微信后重试");
        await new Promise((resolve, reject) => wx.navigateToMiniProgram({
          appId: result.appId, path: result.path, envVersion: "release", success: resolve, fail: reject
        }));
        // Navigation success and referrerInfo.extraData.is_auth are not proof of consent.
        // onShow reloads 4.13 from the server after the user returns.
        jumped = true;
        return;
      }
      if (typeof wx.requestMerchantTransfer !== "function" || (wx.canIUse && !wx.canIUse("requestMerchantTransfer"))) throw new Error("当前微信版本不支持，请升级微信后重试");
      const appId = wx.getAccountInfoSync?.().miniProgram?.appId;
      if (!appId || result.appId !== appId || !result.mchId || !result.authorizationPackage) throw new Error("授权信息不完整或与当前小程序不匹配");
      // Native success is only a UI result. The server queries Huifu for effective consent.
      await new Promise((resolve, reject) => wx.requestMerchantTransfer({
        appId,
        mchId: result.mchId,
        package: result.authorizationPackage,
        success: resolve,
        fail: reject
      }));
    } catch (error) {
      if (!this.disposed && owner === this.currentOwner()) wx.showToast({
        title: /cancel/i.test(error.errMsg || "") ? "已取消微信收款授权" : error.message || "微信授权未完成，请刷新后重试",
        icon: "none"
      });
    } finally {
      this.authorizing = false;
      if (!this.disposed && owner === this.currentOwner()) {
        this.setData({ submitting: false });
        if (!jumped && !this.wasHidden) await this.load();
      }
    }
  },
  amountError(raw) {
    if (!String(raw || "").trim()) return "";
    const amount = Number(raw);
    if (!Number.isFinite(amount) || amount <= 0) return "请输入有效的提现金额";
    const context = this.withdrawContext || {};
    if (Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001) return "提现金额最多支持两位小数";
    if (Number.isFinite(context.maxAmount) && context.maxAmount > 0 && amount > context.maxAmount) return `当前支付渠道单笔最多支持 ¥${context.maxAmount}，请调整金额`;
    if (amount > Number(context.balance || 0)) return "提现金额不能超过可提现余额";
    const amountCents = Math.round(amount * 100), feeCents = Math.round(amountCents * (context.feeRate || 0));
    if (amountCents - feeCents < 10) return "扣除手续费后到账金额需达到支付渠道要求的 0.1 元";
    return "";
  },
  previewWithdrawal(raw) {
    if (!String(raw || "").trim() || this.amountError(raw)) return null;
    const cents = Math.round(Number(raw) * 100), feeCents = Math.round(cents * (this.withdrawContext?.feeRate || 0));
    return { amount: (cents / 100).toFixed(2), fee: (feeCents / 100).toFixed(2), arrivalAmount: ((cents - feeCents) / 100).toFixed(2) };
  },
  exchangeError(raw) {
    if (!String(raw || "").trim()) return "";
    const points = Number(raw), context = this.exchangeContext || {};
    if (!Number.isSafeInteger(points) || points <= 0) return "请输入整数积分";
    if (points < Number(context.minimum || 100)) return `最低兑换 ${Number(context.minimum || 100)} 积分`;
    if (points > Number(context.points || 0)) return "积分余额不足";
    const amount = points * Number(context.rate || 0.1);
    return amount < 0.01 ? "兑换金额不足 0.01 元" : "";
  },
  input(e) { this.setData({ amount: e.detail.value, withdrawAmountError: this.amountError(e.detail.value), withdrawPreview: this.previewWithdrawal(e.detail.value) }); },
  exchangeInput(e) {
    const value = Number(e.detail.value), rate = Number(this.exchangeContext?.rate || 0);
    this.setData({ exchangeAmount: e.detail.value, exchangePreview: Number.isFinite(value) && value > 0 ? (value * rate).toFixed(2) : "0.00", exchangePointsError: this.exchangeError(e.detail.value) });
  },
  text(e) { this.setData({ content: e.detail.value }); },
  async confirmTransfer(e) {
    const id = e.currentTarget.dataset.id;
    if (!id || this.data.submitting) return;
    this.setData({ submitting: true });
    try {
      const transfer = await request(`/api/withdrawals/${encodeURIComponent(id)}/transfer-package`);
      if (!transfer.package || !transfer.mchId) throw new Error("提现确认信息不完整，请联系客服");
      if (typeof wx.requestMerchantTransfer !== "function") throw new Error("当前微信版本不支持商户转账确认，请升级微信后重试");
      await new Promise((resolve, reject) => wx.requestMerchantTransfer({
        mchId: transfer.mchId,
        appId: wx.getAccountInfoSync?.().miniProgram?.appId,
        package: transfer.package,
        success: resolve,
        fail: reject
      }));
      wx.showToast({ title: "已提交收款确认", icon: "success" });
      await this.load();
    } catch (error) { wx.showToast({ title: error.errMsg || error.message || "确认收款失败", icon: "none" }); }
    finally { this.setData({ submitting: false }); }
  },
  async confirmWithdrawal() {
    if (this.confirmingWithdrawal || this.data.submitting || this.data.loading || this.data.error || this.disposed) return;
    if (this.data.noWithdrawableBalance || !this.data.amount || this.amountError(this.data.amount)
      || (this.data.authorizationRequired !== false && this.data.authorizationStatus !== "active")) return this.submit();
    const owner = this.currentOwner(), version = this.loadVersion, amount = this.data.amount;
    const preview = this.previewWithdrawal(amount);
    this.confirmingWithdrawal = true;
    this.setData({ confirmingWithdrawal: true });
    try {
      const result = await new Promise((resolve, reject) => wx.showModal({
        title: "确认提现",
        content: `申请金额：¥${preview.amount}\n平台手续费：¥${preview.fee}\n预计到账：¥${preview.arrivalAmount}\n预计到账未扣除渠道依法代扣的税费（如有）。\n${this.data.withdrawRules.arrivalNotice}`,
        confirmText: "确认申请", cancelText: "再想想", success: resolve, fail: reject
      }));
      if (!result.confirm || this.disposed || owner !== this.currentOwner() || version !== this.loadVersion || amount !== this.data.amount) return;
      await this.submit();
    } catch {
      if (!this.disposed && owner === this.currentOwner()) wx.showToast({ title: "未完成提现确认，请重试", icon: "none" });
    } finally {
      this.confirmingWithdrawal = false;
      if (!this.disposed) this.setData({ confirmingWithdrawal: false });
    }
  },
  async submit() {
    if (this.data.submitting) return;
    if (this.type === "withdraw" && (this.disposed || this.data.loading || this.data.error)) return;
    if (this.type === "withdraw" && (this.data.noWithdrawableBalance || !this.data.amount || this.amountError(this.data.amount))) {
      const error = this.data.noWithdrawableBalance ? "暂无可提现余额" : this.amountError(this.data.amount) || "请输入提现金额";
      wx.showToast({ title: error, icon: "none" });
      return;
    }
    if (this.type === "withdraw" && this.data.authorizationRequired !== false && this.data.authorizationStatus !== "active") {
      wx.showToast({ title: "请先完成微信收款授权并刷新状态", icon: "none" });
      return;
    }
    this.setData({ submitting: true });
    try {
      if (this.type === "pointExchange") {
        const error = this.exchangeError(this.data.exchangeAmount);
        if (!this.data.exchangeAmount || error) throw new Error(error || "请输入兑换积分");
        await request("/api/points/exchange-balance", { method: "POST", data: { points: Number(this.data.exchangeAmount), idempotencyKey: `pbe:${Date.now()}:${Math.random().toString(36).slice(2)}` } });
      } else if (this.type === "withdraw") {
        const amount = Number(this.data.amount || 0), owner = this.currentOwner();
        if (!this.withdrawAttempt || this.withdrawAttempt.owner !== owner || this.withdrawAttempt.amount !== amount) this.withdrawAttempt = { owner, amount, key: `wd:${Date.now()}:${Math.random().toString(36).slice(2)}` };
        await request("/api/withdrawals", { method: "POST", data: { amount, channel: "wechat", idempotencyKey: this.withdrawAttempt.key } });
        this.withdrawAttempt = null;
      }
      else await request("/api/tickets", { method: "POST", data: { type: this.type === "customerService" ? "customer_service" : this.type, subject: this.data.title, content: this.data.content || "" } });
      wx.showToast({ title: this.type === "pointExchange" ? "兑换成功" : "提交成功" }); this.setData({ amount: "", exchangeAmount: "", exchangePreview: "0.00", content: "" }); await this.load();
    } catch (error) { wx.showToast({ title: error.message, icon: "none" }); } finally { this.setData({ submitting: false }); }
  }
});
