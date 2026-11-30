import { api, hasUserSession, loginUser, logoutUser } from "./api.js";
import { renderPage, toast } from "./render.js";

const state = {
  page: "home",
  activeTab: "home",
  tabsBound: false,
  user: null,
  home: {},
  products: [],
  exchangeProducts: [],
  taskTypes: [],
  tasks: [],
  submissions: [],
  orders: [],
  invite: null,
  pickupSites: [],
  deliveryTeams: [],
  addresses: [],
  pointLedger: [],
  payments: [],
  ranking: null,
  withdrawals: [],
  supportTickets: [],
  selectedProduct: null,
  selectedTask: null,
  selectedOrderId: null,
  selectedDeliverySlot: "",
  editingAddressId: null,
  categoryName: "全部",
  categoryMode: "all",
  cart: []
};

async function safeApi(path, fallback, options) {
  try {
    return await api(path, options);
  } catch (error) {
    if (error.code !== "AUTH_REQUIRED") toast(error.message);
    return fallback;
  }
}

async function loadInitialData() {
  const [home, config, exchangeProducts, taskTypes, tasks, pickupSites, deliveryTeams, catalogProducts] = await Promise.all([
    safeApi("/api/home", {}),
    safeApi("/api/config", {}),
    safeApi("/api/points-exchange", []),
    safeApi("/api/task-types", []),
    safeApi("/api/tasks", []),
    safeApi("/api/pickup-sites", []),
    safeApi("/api/delivery/teams", []),
    safeApi("/api/products", [])
  ]);

  let user = home.user || null;
  const privateData = {
    submissions: [], orders: [], invite: null, addresses: [], pointLedger: [],
    payments: [], ranking: null, withdrawals: [], supportTickets: []
  };
  if (hasUserSession()) {
    user = await safeApi("/api/me", null);
    if (user) {
      [privateData.submissions, privateData.orders, privateData.invite, privateData.addresses,
        privateData.pointLedger, privateData.payments, privateData.ranking, privateData.withdrawals,
        privateData.supportTickets] = await Promise.all([
        safeApi("/api/submissions", []),
        safeApi("/api/orders", []),
        safeApi("/api/invite/info", null),
        safeApi("/api/addresses", []),
        safeApi("/api/points-ledger", []),
        safeApi("/api/payments", []),
        safeApi("/api/ranking", null),
        safeApi("/api/withdrawals", []),
        safeApi("/api/tickets", [])
      ]);
    }
  }

  state.home = home;
  state.config = config;
  const configuredSlots = Array.isArray(config.deliveryTimeSlots) ? config.deliveryTimeSlots : [];
  state.selectedDeliverySlot = configuredSlots[0] || "";
  state.user = user;
  state.products = catalogProducts;
  state.exchangeProducts = exchangeProducts;
  state.taskTypes = taskTypes;
  state.tasks = tasks;
  state.submissions = privateData.submissions;
  state.orders = privateData.orders;
  state.invite = privateData.invite;
  state.pickupSites = pickupSites;
  state.deliveryTeams = deliveryTeams;
  state.addresses = privateData.addresses;
  state.pointLedger = privateData.pointLedger;
  state.payments = privateData.payments;
  state.ranking = privateData.ranking;
  state.withdrawals = privateData.withdrawals;
  state.supportTickets = privateData.supportTickets;
  renderPage(state);
}

async function refreshUser() {
  state.user = await safeApi("/api/me", state.user);
  state.orders = await safeApi("/api/orders", state.orders);
  state.pointLedger = await safeApi("/api/points-ledger", state.pointLedger);
  state.payments = await safeApi("/api/payments", state.payments);
  state.ranking = await safeApi("/api/ranking", state.ranking);
}

function cartItemsForOrder(items = state.cart) {
  return items.map((item) => ({ productId: item.id, quantity: Math.max(1, Number(item.quantity || 1)) }));
}

function browserPaymentChannel() {
  return state.config?.testBypassEnabled ? "mock_pay" : "lfwin_qrcode";
}

async function completeBrowserPayment(payment) {
  if (payment.payScene === "member_open") throw new Error("已停止会员直接付费，请查询历史订单或联系客服");
  if (payment.channel === "mock_pay") {
    await api(`/api/payments/${payment.payNo}/mock-callback`, { method: "POST", body: JSON.stringify({ status: "paid" }) });
    return true;
  }
  const result = await api(`/api/payments/${payment.payNo}/lfwin`, { method: "POST", body: JSON.stringify({ method: "qrcode" }) });
  const paymentUrl = result.provider?.qrCode || result.provider?.paymentUrl;
  if (!paymentUrl) throw new Error("支付二维码暂时不可用，请稍后重试");
  if (typeof window !== "undefined" && typeof window.open === "function") window.open(paymentUrl, "_blank", "noopener,noreferrer");
  toast("支付二维码已生成，请完成支付后刷新订单状态");
  return false;
}

function getDefaultPaymentMode(items) {
  if (items.every((item) => item.purePointsOnly)) return "pure_points";
  if (items.some((item) => item.purePointsOnly)) return null;
  return "cash";
}

function isMemberUser() {
  const user = state.user;
  if (!user) return false;
  if (typeof user.isMember === "boolean") return user.isMember;
  return Boolean(user.memberUntil && new Date(user.memberUntil).getTime() > Date.now());
}

function hasCashItems(items = []) {
  return items.some((item) => !item.purePointsOnly);
}

function ensureMemberForCash(items = [], message = "现金购物需要有效会员，可购买专区商品获赠会员") {
  if (!hasCashItems(items) || isMemberUser() || items.every(item => item.category === "买商品送会员" && item.membershipGiftDays > 0)) return true;
  toast(message);
  state.page = "membership";
  renderPage(state);
  return false;
}

function getDeliveryAddressText() {
  const address = state.addresses.find((item) => item.isDefault) || state.addresses[0];
  if (!address) return "";
  return [address.province, address.city, address.district, address.detail].filter(Boolean).join(" ");
}

function getDeliveryAddressId() {
  return (state.addresses.find((item) => item.isDefault) || state.addresses[0])?.id;
}

async function submitOrder(items, paymentMode, fulfillmentType = "pickup") {
  if (!items.length) return toast("请先选择商品");
  if (!paymentMode) return toast("纯积分商品请单独结算，避免出现现金补差入口");
  state.user = await api("/api/me");
  if (paymentMode !== "pure_points" && !ensureMemberForCash(items)) return;
  const payload = {
    paymentMode,
    fulfillmentType,
    pickupSiteId: fulfillmentType === "pickup" ? state.pickupSites[0]?.id || "site_001" : undefined,
    deliveryAddress: fulfillmentType === "delivery" ? getDeliveryAddressText() : undefined,
    addressId: fulfillmentType === "delivery" ? getDeliveryAddressId() : undefined,
    deliveryTimeSlot: fulfillmentType === "delivery"
      ? (state.selectedDeliverySlot || state.config?.deliveryTimeSlots?.[0])
      : undefined,
    items: cartItemsForOrder(items)
  };
  const order = await api("/api/orders", { method: "POST", body: JSON.stringify(payload) });
  if (order.status === "pending_payment") {
    const payment = await api(`/api/orders/${order.id}/payments`, { method: "POST", body: JSON.stringify({ channel: browserPaymentChannel() }) });
    if (!await completeBrowserPayment(payment)) {
      await refreshUser();
      renderPage(state);
      return;
    }
    toast(`支付单 ${payment.payNo} 已支付成功`);
  } else {
    toast("纯积分兑换成功，已生成核销码");
  }
  await refreshUser();
  state.cart = state.cart.filter((cartItem) => !items.some((item) => item.id === cartItem.id));
  state.page = "orders";
  renderPage(state);
}

async function createOrder(productId, paymentMode, fulfillmentType = "pickup") {
  const product = findProduct(productId);
  if (!product) return toast("商品不存在");
  return submitOrder([{ ...product, quantity: 1 }], paymentMode, fulfillmentType);
}

async function subscribeMember(paymentMode = "pure_points") {
  if (paymentMode !== "pure_points") return;
  const payment = await api("/api/member/payments", { method: "POST", body: JSON.stringify({ months: 1, paymentMode, channel: browserPaymentChannel(), idempotencyKey: `web-member:${paymentMode}:${Date.now()}` }) });
  if (payment.status !== "paid" || Number(payment.amount) !== 0) throw new Error("积分开通结果待核对，请刷新或联系客服");
  state.user = await api("/api/me");
  state.payments = await safeApi("/api/payments", state.payments);
  toast("月会员已开通，可以使用现金购物");
  renderPage(state);
}

async function submitTask(form) {
  const task = state.selectedTask || state.tasks[0];
  if (!task) return toast("暂无可提交任务");
  const payload = Object.fromEntries(new FormData(form).entries());
  const submission = await api(`/api/tasks/${task.id}/submit`, { method: "POST", body: JSON.stringify(payload) });
  state.submissions = [submission, ...state.submissions];
  state.page = "submissions";
  toast("任务已提交，等待后台审核");
  renderPage(state);
}

async function openTask(taskId) {
  const fallback = state.tasks.find((task) => task.id === taskId);
  state.selectedTask = await safeApi(`/api/tasks/${taskId}`, fallback);
  setPage("taskDetail");
}

async function requestRefund(orderId) {
  if (!orderId) return toast("暂无可退款订单");
  const order = await api(`/api/orders/${encodeURIComponent(orderId)}`);
  if (order.refundSummary?.hasPending) return toast('本订单有处理中售后，请等待处理完成');
  if (order.refundSummary?.pricingError) return toast(order.refundSummary.pricingError);
  const items = [];
  for (const item of order.items || []) {
    const available = order.refundSummary?.items?.find(row => row.productId === item.productId)?.refundableQuantity || 0;
    if (!available) continue;
    const raw = window.prompt(`${item.product?.name || item.title}：可退 ${available} 件，请输入本次退货数量（0 表示不退）`, '0');
    if (raw === null) return;
    const quantity = Number(raw);
    if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(quantity) || quantity < 0 || quantity > available) return toast('数量无效，请重新申请');
    if (quantity) items.push({ productId: item.productId, quantity });
  }
  if (!items.length) return toast('未选择退货商品');
  const reason = window.prompt('请填写退款退货原因', '');
  if (!reason?.trim()) return;
  const preview = await api(`/api/orders/${encodeURIComponent(orderId)}/refund-preview`, { method: 'POST', body: JSON.stringify({ items }) });
  if (!window.confirm(`${preview.items.map(item => `${item.title} × ${item.quantity}`).join('\n')}\n退现金 ¥${preview.refundCashAmount}，退积分 ${preview.refundPointAmount}，含配送费 ¥${preview.refundDeliveryFee || 0}。确认申请？`)) return;
  await api(`/api/orders/${encodeURIComponent(orderId)}/refunds`, { method: "POST", body: JSON.stringify({ reason: reason.trim(), items, idempotencyKey: `refund:${Date.now()}:${Math.random().toString(36).slice(2)}` }) });
  toast("退款申请已提交，等待财务审核");
  await refreshUser();
  renderPage(state);
}

async function requestWithdrawal() {
  const amount = Number(document.querySelector("#withdrawAmount")?.value);
  if (!Number.isFinite(amount) || amount <= 0 || Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001) throw new Error("请输入有效的提现金额，最多支持两位小数");
  const withdrawal = await api("/api/withdrawals", { method: "POST", body: JSON.stringify({ amount, channel: "wechat" }) });
  const completed = state.config?.testBypassEnabled
    ? await api(`/api/test/withdrawals/${encodeURIComponent(withdrawal.id)}/complete`, { method: "POST", body: "{}" })
    : null;
  state.withdrawals = [completed?.withdrawal || withdrawal, ...state.withdrawals];
  await refreshUser();
  toast("提现申请已提交，等待财务审核");
  renderPage(state);
}

async function submitTicket(form) {
  const payload = Object.fromEntries(new FormData(form).entries());
  const ticket = await api("/api/tickets", { method: "POST", body: JSON.stringify(payload) });
  state.supportTickets = [ticket, ...state.supportTickets];
  toast("已提交，后台客服会跟进处理");
  renderPage(state);
}

async function saveAddress(form) {
  const payload = Object.fromEntries(new FormData(form).entries());
  payload.isDefault = form.querySelector("[name=isDefault]")?.checked || state.addresses.length === 0;
  const addressId = state.editingAddressId;
  const saved = await api(addressId ? `/api/addresses/${addressId}` : "/api/addresses", {
    method: addressId ? "PATCH" : "POST",
    body: JSON.stringify(payload)
  });
  state.addresses = addressId ? state.addresses.map((item) => (item.id === saved.id ? saved : item)) : [saved, ...state.addresses];
  if (saved.isDefault) state.addresses = state.addresses.map((item) => ({ ...item, isDefault: item.id === saved.id }));
  state.editingAddressId = null;
  toast(addressId ? "地址已更新" : "地址已新增");
  renderPage(state);
}

async function setDefaultAddress(addressId) {
  const saved = await api(`/api/addresses/${addressId}`, { method: "PATCH", body: JSON.stringify({ isDefault: true }) });
  state.addresses = state.addresses.map((item) => ({ ...item, isDefault: item.id === saved.id }));
  toast("默认地址已更新");
  renderPage(state);
}

async function deleteAddress(addressId) {
  await api(`/api/addresses/${addressId}`, { method: "DELETE" });
  state.addresses = await safeApi("/api/addresses", state.addresses.filter((item) => item.id !== addressId));
  state.editingAddressId = null;
  toast("地址已删除");
  renderPage(state);
}

function setPage(page) {
  if (state.page === page) return;
  state.page = page;
  renderPage(state);
}

async function switchTab(tab) {
  if (!tab) return;
  if (state.activeTab === tab && state.page === tab) return;
  state.activeTab = tab;
  document.querySelectorAll(".tabs button").forEach((button) => {
    button.classList.toggle("active", button.dataset.tab === tab);
  });
  setPage(tab);
  if (["home", "category"].includes(tab)) {
    const version = state.catalogVersion = (state.catalogVersion || 0) + 1;
    const [home, products, exchangeProducts] = await Promise.all([api("/api/home"), api("/api/products"), api("/api/points-exchange")]);
    if (version !== state.catalogVersion || state.activeTab !== tab) return;
    state.home = home; state.products = products; state.exchangeProducts = exchangeProducts;
    renderPage(state);
  }
}

function findProduct(productId) {
  return state.products.concat(state.exchangeProducts, state.home?.bannerProduct || []).find((item) => item.id === productId);
}

function addToCart(product) {
  const existing = state.cart.find((item) => item.id === product.id);
  if (existing) existing.quantity = Math.min(99, Number(existing.quantity || 1) + 1);
  else state.cart.push({ ...product, quantity: 1 });
}

function changeCartQuantity(productId, delta) {
  const item = state.cart.find((candidate) => candidate.id === productId);
  if (!item) return;
  item.quantity = Math.max(1, Math.min(99, Number(item.quantity || 1) + delta));
  renderPage(state);
}

function setCategoryName(name) {
  if (state.categoryName === (name || "全部") && state.page === "category") return;
  state.categoryName = name || "全部";
  state.page = "category";
  state.activeTab = "category";
  renderPage(state);
}

function setCategoryMode(mode) {
  if (state.categoryMode === (mode || "all") && state.page === "category") return;
  state.categoryMode = mode || "all";
  state.page = "category";
  state.activeTab = "category";
  renderPage(state);
}

function bindTabs() {
  if (state.tabsBound) return;
  state.tabsBound = true;

  document.querySelector(".tabs")?.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-tab]");
    if (!button) return;
    event.preventDefault();
    event.stopPropagation();
    switchTab(button.dataset.tab).catch((error) => toast(error.message));
  });
}

function bindGlobalActions() {
  document.body.addEventListener("click", (event) => {
    const tab = event.target.closest("[data-tab]")?.dataset.tab;
    if (tab) {
      event.preventDefault();
      switchTab(tab).catch((error) => toast(error.message));
      return;
    }

    const productOpen = event.target.closest("[data-product-open]")?.dataset.productOpen;
    if (productOpen) {
      api(`/api/products/${encodeURIComponent(productOpen)}`).then(product => {
        state.selectedProduct = product;
        state.products = state.products.filter(item => item.id !== product.id).concat(product);
        setPage("product");
      }).catch(error => toast(error.message));
      return;
    }

    const cartProduct = event.target.closest("[data-cart-product]")?.dataset.cartProduct;
    if (cartProduct) {
      const product = findProduct(cartProduct);
      if (!product) return toast("商品不存在");
      if (!ensureMemberForCash([product], "开通月会员后可将现金商品加入购物车")) return;
      addToCart(product);
      toast("已加入购物车");
      renderPage(state);
      return;
    }

    const orderOpen = event.target.closest("[data-order-open]")?.dataset.orderOpen;
    if (orderOpen) {
      state.selectedOrderId = orderOpen;
      setPage("orderDetail");
      return;
    }

    const orderReceive = event.target.closest("[data-order-receive]")?.dataset.orderReceive;
    if (orderReceive) {
      api(`/api/orders/${encodeURIComponent(orderReceive)}/receive`, { method: "POST" })
        .then(result => {
          state.orders = state.orders.map(order => order.id === result.id ? result : order);
          toast("已确认收货");
          renderPage(state);
        })
        .catch(error => toast(error.message));
      return;
    }

    const cartQty = event.target.closest("[data-cart-qty]");
    if (cartQty) {
      changeCartQuantity(cartQty.dataset.cartQty, Number(cartQty.dataset.delta || 0));
      return;
    }

    const cartRemove = event.target.closest("[data-cart-remove]")?.dataset.cartRemove;
    if (cartRemove) {
      state.cart = state.cart.filter((item) => item.id !== cartRemove);
      renderPage(state);
      return;
    }

    const categoryName = event.target.closest("[data-category-name]")?.dataset.categoryName;
    if (categoryName) {
      setCategoryName(categoryName);
      return;
    }

    const categoryMode = event.target.closest("[data-category-mode]")?.dataset.categoryMode;
    if (categoryMode) {
      setCategoryMode(categoryMode);
      return;
    }

    const buy = event.target.closest("[data-buy]");
    if (buy) {
      const fulfillmentType = state.page === "checkoutDelivery" ? "delivery" : "pickup";
      createOrder(buy.dataset.buy, buy.dataset.mode, fulfillmentType).catch((error) => toast(error.message));
      return;
    }

    const checkoutSubmit = event.target.closest("[data-checkout-submit]")?.dataset.checkoutSubmit;
    if (checkoutSubmit) {
      const paymentMode = getDefaultPaymentMode(state.cart);
      if (!ensureMemberForCash(state.cart, "现金商品需要先开通月会员后结算")) return;
      submitOrder(state.cart, paymentMode, checkoutSubmit).catch((error) => toast(error.message));
      return;
    }

    const editAddress = event.target.closest("[data-edit-address]")?.dataset.editAddress;
    if (editAddress) {
      state.editingAddressId = editAddress;
      renderPage(state);
      return;
    }

    const defaultAddress = event.target.closest("[data-default-address]")?.dataset.defaultAddress;
    if (defaultAddress) {
      setDefaultAddress(defaultAddress).catch((error) => toast(error.message));
      return;
    }

    const removeAddress = event.target.closest("[data-delete-address]")?.dataset.deleteAddress;
    if (removeAddress) {
      deleteAddress(removeAddress).catch((error) => toast(error.message));
      return;
    }

    const taskButton = event.target.closest("[data-task]");
    if (taskButton) {
      openTask(taskButton.dataset.task).catch((error) => toast(error.message));
      return;
    }

    const page = event.target.closest("[data-page]")?.dataset.page;
    if (page) {
      event.preventDefault();
      setPage(page);
      return;
    }

    const refundButton = event.target.closest("[data-refund]");
    if (refundButton) requestRefund(refundButton.dataset.refund).catch((error) => toast(error.message));

    const action = event.target.closest("[data-action]")?.dataset.action;
    if (action === "logout") {
      logoutUser().finally(() => {
        state.user = null;
        state.submissions = [];
        state.orders = [];
        state.invite = null;
        state.addresses = [];
        state.pointLedger = [];
        state.payments = [];
        state.ranking = null;
        state.withdrawals = [];
        state.supportTickets = [];
        state.page = "profile";
        state.activeTab = "profile";
        renderPage(state);
      });
      return;
    }
    if (action === "member" || action === "memberCash") { state.categoryMode = "all"; state.search = ""; setCategoryName("买商品送会员"); }
    if (action === "memberPoints") subscribeMember("pure_points").catch((error) => toast(error.message));
    if (action === "withdraw") requestWithdrawal().catch((error) => toast(error.message));
  });

  document.body.addEventListener("change", (event) => {
    const slot = event.target.closest("[data-delivery-slot]");
    if (!slot) return;
    state.selectedDeliverySlot = slot.value || "";
    renderPage(state);
  });

  document.body.addEventListener("submit", (event) => {
    event.preventDefault();
    const loginForm = event.target.closest("[data-user-login]");
    if (loginForm) {
      const fields = new FormData(loginForm);
      loginUser(fields.get("userId"), fields.get("password"))
        .then(async (result) => {
          state.user = result.user || null;
          await loadInitialData();
          state.page = "profile";
          state.activeTab = "profile";
          renderPage(state);
        })
        .catch((error) => toast(error.message));
      return;
    }
    const taskForm = event.target.closest("[data-submit-task]");
    if (taskForm) {
      submitTask(taskForm).catch((error) => toast(error.message));
      return;
    }
    const addressForm = event.target.closest("[data-address-form]");
    if (addressForm) saveAddress(addressForm).catch((error) => toast(error.message));
    const ticketForm = event.target.closest("[data-ticket-form]");
    if (ticketForm) submitTicket(ticketForm).catch((error) => toast(error.message));
  });
}

async function init() {
  bindTabs();
  bindGlobalActions();
  renderPage(state);
  await loadInitialData();
}

init().catch((error) => toast(error.message));
