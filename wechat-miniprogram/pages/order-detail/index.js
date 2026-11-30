const orderApi = require("../../utils/api");
const { request } = orderApi;
const resolveAssetUrl = orderApi.resolveAssetUrl || (value => value);
const { pay } = require("../../utils/payment");
const wechatOrders = require("../../utils/wechat-orders");
const shippingNotifications = require("../../utils/shipping-notifications");
const { createPickupQr } = require("../../utils/pickup-qr");
const ORDER_LABELS = { pending_payment: "待付款", paid: "已付款", completed: "已完成", cancelled: "已取消", closed: "已关闭", refunding: "退款处理中", refunded: "已退款" };
const FULFILLMENT_LABELS = { not_started: "尚未安排", pending_pickup: "待自提", picked_up: "已自提", pending_ship: "待配送", shipping: "配送中", delivered: "已送达", cancelled: "已取消" };
const REFUND_LABELS = { pending_review: "等待退款审核", approved: "已审核，待退款", sending: "正在提交退款", unknown: "退款结果待核对", refunding: "退款处理中", processing: "退款处理中", refunded: "退款已完成", rejected: "退款未通过", failed: "退款失败，待处理" };
function nextStep(order) {
  if (order.status === "pending_payment") return "请完成付款；如已付款，请查询结果后再决定是否继续支付。";
  if (order.status === "refunding") return "退款申请已提交，请在下方查看审核和退款进度。";
  if (order.status === "refunded") return "退款账务已完成。如涉及退货，商品验收由工作人员另行核对。";
  if (order.status === "cancelled" || order.status === "closed") return "订单已结束，可返回商城选购。";
  if (order.status === "completed") return order.wechatReceiptRequired && !order.wechatOrderSync?.receiptConfirmedAt ? "商品已交付，请通过下方微信确认收货。如有售后问题，可申请退款。" : "订单已完成。如有售后问题，可填写原因申请退款。";
  if (order.status === "paid" && order.fulfillmentStatus === "pending_pickup") return ["ready", "received"].includes(order.stationStatus) ? "商品已到站，请前往下方自提点，向工作人员出示自提码。" : order.stationStatus === "exception" ? "站点正在处理商品异常，请等待通知或联系客服。" : "商品正在备货，请等待站点确认到货后再前往自提。";
  if (order.status === "paid" && order.fulfillmentStatus === "pending_ship") return "付款已确认，等待商家安排配送。";
  if (order.status === "paid" && order.fulfillmentStatus === "shipping") return "商品正在配送，请实际收到商品后再确认收货。";
  if (order.status === "paid" && order.fulfillmentStatus === "delivered") return order.wechatReceiptRequired ? "商品已送达，请通过微信确认收货。" : "商品已送达，请确认收货；超过自动确认期限后系统将自动完成订单。";
  return "请刷新查看最新订单进度。";
}
Page({
  data: { order: null, pickupQr: null, reason: "", refundSelections: {}, refundSelectionCount: 0, error: "", busy: false, loading: false, needLogin: false },
  onLoad(query) { this.id = query.id; },
  async onShow() { await wechatOrders.reconcilePending(); return this.load(); },
  onHide() { this.version = (this.version || 0) + 1; this.setData({ pickupQr: null }); },
  onUnload() { this.version = (this.version || 0) + 1; this.ownerId = null; },
  sameOwner(owner = this.ownerId) { return Boolean(owner && owner === this.ownerId && owner === wx.getStorageSync("tgg_user")?.id && wx.getStorageSync("tgg_token")); },
  canAct() {
    if (!this.sameOwner()) { this.load(); return false; }
    return !this.data.busy && !this.data.loading && Boolean(this.data.order) && !this.data.error;
  },
  goLogin() { wx.navigateTo({ url: "/pages/login/index" }); },
  async load() {
    const version = this.version = (this.version || 0) + 1;
    const owner = wx.getStorageSync("tgg_user")?.id;
    if (this.ownerId !== owner) { this.refundAttempt = null; this.setData({ reason: "" }); }
    this.ownerId = owner;
    this.setData({ order: null, pickupQr: null, error: "", loading: false, needLogin: false, refundSelections: {}, refundSelectionCount: 0 });
    if (!this.sameOwner(owner)) { this.setData({ error: "请登录后查看订单", needLogin: true }); return; }
    if (!this.id) { this.setData({ error: "缺少订单编号，请从订单列表重新进入" }); return; }
    this.setData({ loading: true });
    try {
      const order = await request("/api/orders/" + encodeURIComponent(this.id));
      if (!order) throw new Error("订单不存在");
      order.items = (order.items || []).map(item => ({ ...item, ...(order.refundSummary?.items || []).find(row => row.productId === item.productId), product: { ...(item.product || {}), name: item.product?.name || item.title, image: resolveAssetUrl(item.product?.image || "") } }));
      const refunds = await Promise.all((order.refunds || []).map(refund => request("/api/refunds/" + encodeURIComponent(refund.id)).catch(() => refund)));
      if (version !== this.version || !this.sameOwner(owner)) return;
      // A QR generation failure must not prevent payment/refund progress or the
      // existing numeric pickup-code fallback from being displayed.
      let pickupQr = null;
      try { pickupQr = createPickupQr(order); } catch {}
      order.shippingNotificationText = shippingNotifications.label(order.shippingNotification);
      this.setData({ pickupQr, order: { ...order, statusText: ORDER_LABELS[order.status] || "订单状态待核对", fulfillmentText: ["cancelled", "closed", "refunded"].includes(order.status) ? "" : FULFILLMENT_LABELS[order.fulfillmentStatus] || "", nextStep: nextStep(order), refunds: refunds.map(refund => ({ ...refund, statusText: REFUND_LABELS[refund.status] || "退款状态待核对" })) }, error: "", needLogin: false });
    } catch (error) { if (version === this.version) this.setData({ error: error.message, needLogin: error.statusCode === 401 }); }
    finally { if (version === this.version) this.setData({ loading: false }); }
  },
  reason(e) { this.setData({ reason: e.detail.value }); },
  selectRefundItems(e) {
    if (this.data.busy) return;
    const selected = {};
    for (const id of e.detail.value) {
      const item = this.data.order.items.find(row => row.productId === id);
      if (item?.refundableQuantity > 0) selected[id] = this.data.refundSelections[id] || 1;
    }
    this.setData({ refundSelections: selected, refundSelectionCount: Object.keys(selected).length });
  },
  refundQuantity(e) {
    if (this.data.busy) return;
    const id = e.currentTarget.dataset.id;
    if (!Object.prototype.hasOwnProperty.call(this.data.refundSelections, id)) return;
    this.setData({ refundSelections: { ...this.data.refundSelections, [id]: e.detail.value } });
  },
  async subscribeShipping() {
    if (!this.canAct() || !this.data.order.shippingNotification?.canSubscribe) return;
    const owner = this.ownerId;
    this.setData({ busy: true });
    try {
      const grant = await shippingNotifications.requestAuthorization(this.data.order.shippingNotification);
      if (!this.sameOwner(owner)) return;
      if (!grant) return wx.showToast({ title: "未开启提醒，可继续在订单页查看进度", icon: "none" });
      await request('/api/orders/' + encodeURIComponent(this.id) + '/shipping-subscription', { method: 'POST', data: grant });
      if (!this.sameOwner(owner)) return;
      wx.showToast({ title: "已订阅发货提醒", icon: "none" });
      await this.load();
    } catch (error) { if (this.sameOwner(owner)) wx.showToast({ title: error.message, icon: "none" }); }
    finally { this.setData({ busy: false }); }
  },
  async queryPayment() {
    if (!this.canAct()) return;
    const owner = this.ownerId;
    this.setData({ busy: true });
    try {
      const payments = await request("/api/payments");
      if (!this.sameOwner(owner)) return;
      const payment = payments.find(item => item.orderId === this.id && item.direction === "in" && item.status === "pending");
      const config = await request("/api/config");
      if (!this.sameOwner(owner)) return;
      if (config.testBypassEnabled) {
        wx.showToast({ title: payment ? "请点击支付完成测试" : "请刷新查看订单状态", icon: "none" });
        await this.load();
        return;
      }
      if (payment && (payment.metadata?.lfwin?.providerOrderNo || payment.metadata?.lfwin?.submissionState)) {
        const result = await request("/api/payments/" + encodeURIComponent(payment.payNo) + "/lfwin/query", { method: "POST", data: {} });
        wx.showToast({ title: result.payment?.status === "paid" ? "付款已确认" : "尚未确认付款", icon: "none" });
      } else wx.showToast({ title: "请刷新查看订单状态", icon: "none" });
      await this.load();
    } catch (error) { wx.showToast({ title: error.message, icon: "none" }); }
    finally { this.setData({ busy: false }); }
  },
  async pay() {
    if (!this.canAct()) return;
    const owner = this.ownerId;
    this.setData({ busy: true });
    try {
      const payment = await request("/api/orders/" + encodeURIComponent(this.id) + "/payments", { method: "POST", data: { channel: "lfwin_wechat_mini" } });
      if (!this.sameOwner(owner)) return;
      await pay(payment);
      await this.load();
    } catch (error) { wx.showToast({ title: error.message, icon: "none" }); }
    finally { this.setData({ busy: false }); }
  },
  async action(e) {
    if (!this.canAct()) return;
    const action = e.currentTarget.dataset.action;
    if (!["cancel", "receive"].includes(action)) return;
    const owner = this.ownerId;
    this.setData({ busy: true });
    try {
      const confirmed = await new Promise(resolve => wx.showModal({ title: action === "cancel" ? "确认取消订单？" : "确认已收到商品？", success: result => resolve(result.confirm), fail: () => resolve(false) }));
      if (!confirmed || !this.sameOwner(owner)) return;
      if (action === "receive") await wechatOrders.confirmReceipt(this.id);
      else await request("/api/orders/" + encodeURIComponent(this.id) + "/" + action, { method: "POST", data: {} });
      await this.load();
    }
    catch (error) { wx.showToast({ title: error.message, icon: "none" }); }
    finally { this.setData({ busy: false }); }
  },
  async refund() {
    if (!this.canAct()) return;
    if (!this.data.reason.trim()) return wx.showToast({ title: "请填写退款原因", icon: "none" });
    const items = Object.entries(this.data.refundSelections).map(([productId, quantity]) => ({ productId, quantity: Number(quantity) })).sort((a, b) => a.productId.localeCompare(b.productId));
    if (!items.length) return wx.showToast({ title: '请选择需要退货的商品', icon: 'none' });
    if (items.some(row => !Number.isSafeInteger(row.quantity) || row.quantity <= 0 || row.quantity > (this.data.order.items.find(item => item.productId === row.productId)?.refundableQuantity || 0))) return wx.showToast({ title: '退货数量须为整数且不能超过可退数量', icon: 'none' });
    const owner = this.ownerId, version = this.version, reason = this.data.reason.trim();
    this.setData({ busy: true });
    try {
      const preview = await request('/api/orders/' + encodeURIComponent(this.id) + '/refund-preview', { method: 'POST', data: { items } });
      if (!this.sameOwner(owner) || version !== this.version) return;
      const confirmed = await new Promise(resolve => wx.showModal({ title: '确认所选商品退款退货',
        content: preview.items.map(row => `${row.title} × ${row.quantity}`).join('\n') + `\n退现金 ¥${Number(preview.refundCashAmount).toFixed(2)}，退积分 ${preview.refundPointAmount}\n含退配送费 ¥${Number(preview.refundDeliveryFee || 0).toFixed(2)}。其余商品继续履约，已交付商品由工作人员跟进退货验收。`,
        success: result => resolve(result.confirm), fail: () => resolve(false) }));
      if (!confirmed || !this.sameOwner(owner) || version !== this.version) return;
      const intent = JSON.stringify({ items, reason });
      if (!this.refundAttempt || this.refundAttempt.intent !== intent) this.refundAttempt = { intent, key: 'refund:' + Date.now() + ':' + Math.random().toString(36).slice(2) };
      await request("/api/orders/" + encodeURIComponent(this.id) + "/refunds", { method: "POST", data: { reason, items, idempotencyKey: this.refundAttempt.key } });
      if (!this.sameOwner(owner)) return;
      this.refundAttempt = null;
      wx.showToast({ title: "已申请退款" }); await this.load();
    } catch (error) { wx.showToast({ title: error.message, icon: "none" }); }
    finally { this.setData({ busy: false }); }
  }
});
