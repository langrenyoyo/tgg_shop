import { pendingApprovalIntents } from "./api.js";
import { renderDashboard } from "./dashboard.js";
import { productEditor } from "./product-editor.js";
import { productImportView } from "./product-import.js";
import { filterFinance, financeToolbar, financeActions } from "./finance-filters.js";
import { adminAccountsView } from "./admin-accounts.js";
import { stationAccountsView } from "./station-accounts.js";
import { printingView } from "./printing.js";
import { wechatOrdersPanel, wechatOrderCell } from "./wechat-orders.js";
import { signinSettings } from "./signin-settings.js";
import { renderGlobalSearch, renderSearchTarget, searchRecords } from "./global-search.js";
let currentAdminState = {};

const viewPermissions = {
  coinSignin: "config:read",
  printing: "order:read",
  dashboard: "order:read",
  orders: "order:read",
  stateMachine: "order:read",
  deliveryTeam: "delivery:dispatch",
  products: "product:read",
  pointsExchange: "product:read",
  homeOps: "config:read",
  users: "customer:read",
  addressBook: "customer:read",
  inviteAudit: "customer:read",
  customerTickets: "ticket:write",
  agentsPickup: "pickup_site:write",
  stationStaff: "admin:manage",
  taskReview: "task:review",
  financeRefund: "refund:approve",
  ledger: "ledger:read",
  ranking: "ranking:read",
  monthlyReward: "config:read",
  permissions: "role:read",
  exceptions: "exception:read",
  settings: "config:read"
};

const titles = {
  search: ["全局搜索", "查询订单、用户和商品"],
  coinSignin: ["签到设置", "随机轮数、广告顺序、间隔倒计时和固定金币奖励"],
  printing: ["打印管理", "芯烨云设备、自动小票、任务核对与补打"],
  dashboard: ["运营仪表盘", "订单、商品、积分、权限和异常补偿的运营总览"],
  orders: ["订单管理", "查看自提、配送、支付和退款状态"],
  stateMachine: ["订单状态机", "支付、扣分、履约、退款、关闭的边界"],
  deliveryTeam: ["自建配送团队", "配送团队与履约能力配置"],
  products: ["商品与分类管理", "现金商品、积分商品、库存和上下架"],
  pointsExchange: ["纯积分兑换", "需先开通会员、无现金补差入口"],
  homeOps: ["首页运营配置", "Banner、服务承诺和活动入口"],
  users: ["用户/会员管理", "用户状态、积分与会员权益"],
  addressBook: ["用户地址管理", "配送地址、默认地址和服务范围"],
  inviteAudit: ["邀请关系审计", "邀请绑定、提成积分和关系追踪"],
  customerTickets: ["客服工单", "客服、反馈、商务合作和招聘咨询"],
  agentsPickup: ["代理与自提点", "自提点启用、隐藏和核销"],
  stationStaff: ["站点工作人员", "人员账号、站点授权与微信绑定管理"],
  taskReview: ["悬赏任务审核", "任务提交审核与积分入账"],
  financeRefund: ["支付 / 积分 / 提现流水", "财务审批、退款和提现"],
  ledger: ["财务流水", "现金、积分、幂等键和业务单号"],
  ranking: ["积分排行榜", "排行榜刷新与展示配置"],
  monthlyReward: ["月度奖励", "月度阶梯积分奖励结算、筛选和追回"],
  permissions: ["后台角色权限", "角色权限矩阵"],
  exceptions: ["异常补偿中心", "支付、积分、回调、配送和退款异常处理"],
  settings: ["系统设置", "会员、配送、自提、积分和回调配置"]
};

const labelMaps = {
  status: {
    active: "启用",
    pending: "待处理",
    pending_payment: "待支付",
    pending_review: "审核中",
    reviewing: "审核中",
    approved: "已通过",
    rejected: "已拒绝",
    paid: "已支付",
    failed: "失败",
    cancelled: "已取消",
    closed: "已关闭",
    completed: "已完成",
    refunded: "已退款",
    refunding: "退款处理中",
    resolved: "已处理",
    executed: "已执行",
    on: "上架",
    off: "下架",
    not_started: "未开始",
    pending_pickup: "待自提",
    ready: "已到站待提货",
    received: "已到站待提货",
    picked_up: "已提货",
    pending_ship: "待配送",
    pending_delivery: "待配送",
    shipping: "配送中",
    delivered: "已送达",
    delivery_exception: "配送异常"
  },
  paymentMode: {
    cash: "现金支付",
    pure_points: "纯积分兑换",
    points_plus_cash: "积分+现金补差"
  },
  fulfillmentType: {
    pickup: "到店自提",
    delivery: "送货上门"
  },
  payScene: {
    goods_cash: "现金购物",
    member_open: "会员开通",
    cash_diff: "积分补差"
  },
  channel: {
    mock_pay: "模拟支付",
    mock_refund: "模拟退款",
    wechat: "微信",
    alipay: "支付宝",
    manual: "人工处理"
  },
  ledgerType: {
    order_deduct: "下单扣积分",
    order_refund: "订单退积分",
    task_reward: "任务奖励",
    invite_reward: "邀请奖励",
    invite_commission: "邀请提成",
    signin_reward: "签到奖励",
    lottery_reward: "抽奖奖励",
    lottery: "抽奖奖励",
    monthly_reward: "月度奖励",
    monthly_reward_reversal: "月度奖励追回",
    manual_adjust: "人工调整"
  },
  direction: {
    in: "收入",
    out: "支出"
  },
  action: {
    "monthly_reward.settle": "月度奖励结算",
    "monthly_reward.reverse": "月度奖励追回",
    "approval.request": "提交复核申请",
    "approval.execute": "复核通过并执行",
    "approval.reject": "复核驳回",
    "points.adjust": "手工积分调整",
    "config.update": "更新配置"
  }
};

export function renderAdminPage(state) {
  currentAdminState = state || {};
  document.body?.classList?.toggle("admin-login-mode", !state.identity);
  document.querySelector("#adminIdentity").textContent = state.identity?.admin?.name || "未登录";
  document.querySelector("#adminLogout").hidden = !state.identity;
  const [title, subtitle] = titles[state.view] || titles.dashboard;
  document.querySelector("#adminTitle").textContent = title;
  document.querySelector("#adminSubtitle").textContent = subtitle;
  document.querySelectorAll("#adminNav button").forEach((button) => {
    button.classList.toggle("active", button.dataset.view === state.view);
    const permission = viewPermissions[button.dataset.view];
    button.disabled = Boolean(state.loading || (permission && !can(permission)));
    button.title = button.disabled ? `当前角色缺少权限：${permission}` : "";
  });

  if (state.loading) {
    document.querySelector("#adminScreen").innerHTML = '<section class="panel" role="status">正在加载后台数据…</section>';
    return;
  }
  if (!state.identity) {
    const message = state.loginError
      ? `<p class="admin-login-error" role="alert">${escapeHtml(state.loginError)}</p>`
      : '<p class="admin-login-hint">请输入管理员账号和密码</p>';
    document.querySelector("#adminScreen").innerHTML = `<section class="admin-login-panel" aria-labelledby="adminLoginTitle"><div class="admin-login-brand"><span></span><strong>TGG Shop</strong><small>运营后台</small></div><h2 id="adminLoginTitle">管理员登录</h2>${message}<form class="admin-form admin-login-form" data-admin-login><label>账号<input name="username" autocomplete="username" required></label><label>密码<input name="password" type="password" autocomplete="current-password" required></label><button class="action" type="submit">登录</button></form></section>`;
    return;
  }

  const views = {
    search: value => renderGlobalSearch(value, { escapeHtml, escapeAttr, simpleTable, trustedHtml, badge, can }),
    coinSignin: value => signinSettings(value, escapeAttr, can),
    printing: value => printingView(value),
    dashboard,
    orders,
    stateMachine,
    deliveryTeam,
    products,
    pointsExchange,
    homeOps,
    users,
    addressBook,
    inviteAudit,
    customerTickets,
    agentsPickup,
    stationStaff: value => stationAccountsView(value),
    taskReview,
    financeRefund,
    ledger,
    ranking,
    monthlyReward,
    permissions,
    exceptions,
    settings
  };
  const requiredPermission = viewPermissions[state.view];
  document.querySelector("#adminScreen").innerHTML = requiredPermission && !can(requiredPermission)
    ? permissionDenied(requiredPermission)
    : renderSearchTarget(state, escapeHtml) + (views[state.view] || dashboard)(state);
  const pending = can("approval:request") ? pendingApprovalIntents() : [];
  if (pending.length) document.querySelector("#adminScreen").insertAdjacentHTML("afterbegin", `<section class="table-panel"><p>以下审批申请的提交结果待确认。核对原内容后可重试原申请，无需重新填写。</p>${simpleTable("待确认的审批申请", ["操作", "目标", "积分调整", "原申请原因", "操作"], pending.map(item => [zh(item.payload.action, "action"), item.payload.targetId, item.payload.payload?.pointsDelta ?? "-", item.payload.reason || "", trustedHtml(`<button class="action" data-approval-retry="${escapeAttr(item.id)}">重试原申请</button>`)]))}</section>`);
}

export function renderPanelError(selector, error) {
  const message = error?.message || "当前角色无权限";
  document.querySelector(selector).innerHTML = `<div class="empty">${escapeHtml(message)}</div>`;
}

function dashboard(state) {
  return renderDashboard(state, { escapeHtml, can, gatedAction, simpleTable, badge, paymentText, orderActionButtons, trustedHtml });
}

function orders(state) {
  return `${wechatOrdersPanel(state, { escapeHtml, can })}<section class="table-panel">${ordersRows(searchRecords(state, "orders", state.orders || []))}</section>`;
}

function ordersRows(orders) {
  return simpleTable("订单列表", ["订单号", "用户", "商品", "支付", "履约", "状态", "金额/积分", "微信订单同步", "操作"], orders.map((order) => [
    order.id,
    order.userId,
    trustedHtml((order.items || []).map((item) => { const refund = order.refundSummary?.items?.find(row => row.productId === item.productId); return `${escapeHtml(item.title || item.name || item.productId)} x${escapeHtml(item.quantity)}${refund?.refundedQuantity ? `（已退 ${escapeHtml(refund.refundedQuantity)}）` : ''}${refund?.refundingQuantity ? `（售后中 ${escapeHtml(refund.refundingQuantity)}）` : ''}`; }).join("<br>") + (order.fulfillmentItems && order.refundSummary?.hasPending ? '<br>售后商品已从待履约数量中扣除，请按剩余商品处理' : '')),
    zh(order.paymentMode, "paymentMode"),
    zh(order.fulfillmentType, "fulfillmentType"),
    trustedHtml(`${badge(order.status)} ${["cancelled", "closed", "refunded"].includes(order.status) ? "" : badge(order.stationStatus === "ready" || order.stationStatus === "received" ? "ready" : order.fulfillmentStatus, "orange")}`),
    paymentText(order),
    wechatOrderCell(order, { escapeHtml, can, trustedHtml }),
    orderActionButtons(order)
  ]));
}

function stateMachine(state) {
  return `
    <section class="grid-2">
      <article class="table-panel">${stateMachineNodes(state)}</article>
      <article class="table-panel">${orderDiagnostics(state)}</article>
    </section>
    <section class="table-panel">${simpleTable("订单状态流转", ["时间", "订单", "原状态", "新状态", "原因"], (state.orderStatusLogs || []).slice(0, 20).map((item) => [formatDateTime(item.createdAt), item.orderId || item.id, zh(item.fromStatus), zh(item.toStatus), item.reason || "-"]))}</section>
    <section class="table-panel">${exceptionLinkageRows(state)}</section>
  `;
}

function stateMachineNodes(state) {
  return simpleTable("状态机节点", ["节点", "含义"], [["pending_payment", "待支付"], ["paid", "已支付"], ["pending_pickup", "待自提"], ["pending_ship", "待发货"], ["shipping", "配送中"], ["delivered", "已送达"], ["refunded", "已退款"], ["closed", "已关闭"]]);
}

function orderDiagnostics(state) {
  const orders = state.orders || [];
  return `${statCards([["待支付", orders.filter((item) => item.status === "pending_payment").length], ["已支付", orders.filter((item) => item.status === "paid").length], ["已关闭", orders.filter((item) => item.status === "closed").length], ["订单总数", orders.length]])}<div class="note">订单诊断会展示支付、履约和关闭边界，方便检查状态机是否完整。</div>`;
}

function exceptionLinkageRows(state) {
  return simpleTable("异常关联", ["异常单", "业务单号", "类型", "状态"], (state.exceptions || []).slice(0, 12).map((item) => [item.id, item.bizNo || "-", item.type || "-", badge(item.status, item.status === "pending" ? "orange" : "")]));
}

function deliveryTeam(state) {
  return `
    <section class="table-panel">${simpleTable("配送员与配送团队", ["团队", "区域", "状态", "操作"], (state.deliveryTeams || []).map((item) => [
      item.name || item.id,
      item.serviceArea || "-",
      badge(item.enabled === false ? "停用" : "启用", item.enabled === false ? "orange" : ""),
      gatedAction("delivery:dispatch", `<button class="action" data-delivery-team-action="${escapeAttr(item.id)}" data-enabled="${item.enabled === false}">${item.enabled === false ? "启用" : "停用"}</button>`, "无配送权限")
    ]))}</section>
    <section class="panel">${createDeliveryTeamForm()}</section>
  `;
}

function products(state) {
  const rows = searchRecords(state, "products", state.products || []).filter(item => (!state.productStatus || item.status === state.productStatus) && (!state.productSearch || `${item.name} ${item.category} ${item.id}`.includes(state.productSearch)));
  const editing = (state.products || []).find(item => item.id === state.editingProductId) || { purePointsOnly: Boolean(state.newProductPure), ...(state.newProductGift ? { category: "买商品送会员", membershipGiftDays: 30, supportsPoints: false } : {}) };
  return `
    ${statCards([["商品数", (state.products || []).length], ["上架", (state.products || []).filter((item) => item.status === "on").length], ["低库存", (state.products || []).filter((item) => Number(item.stock || 0) <= 20).length], ["纯积分", (state.products || []).filter((item) => item.purePointsOnly).length]])}
    ${state.productMessage ? `<p class="note" role="status">${escapeHtml(state.productMessage)}</p>` : ""}
    ${can("product:read") ? `<button class="action" type="button" data-product-export ${state.productExport?.busy ? "disabled" : ""}>${state.productExport?.busy ? "正在导出…" : "导出全部商品 XLS"}</button>` : ""}
    ${state.productExport?.error ? `<p class="product-form-error" role="alert">${escapeHtml(state.productExport.error)}</p>` : ""}
    ${gatedAction("product:write", '<button class="action" type="button" data-product-new-gift>新增买商品送会员专区商品</button>')}
    <form class="admin-form product-filter" data-product-filter-form><label>搜索商品<input name="search" value="${escapeAttr(state.productSearch || "")}" placeholder="名称、分类或商品编号"></label><label>状态<select name="status"><option value="">全部</option><option value="on" ${state.productStatus === "on" ? "selected" : ""}>已上架</option><option value="off" ${state.productStatus === "off" ? "selected" : ""}>草稿 / 已下架</option></select></label><button class="action" type="submit">查询</button><button class="action" type="button" data-product-edit-cancel>新增商品</button></form>
    <p class="muted-text">拖动商品行可放到其他商品之前或之后；“调整位置”可直接填写全部商品中的序号。顺序同步到商城。</p>
    <section class="table-panel product-sort-table">${simpleTable("商品上架与销售设置", ["排序", "商品", "分类", "价格", "库存", "限购", "状态", "操作"], rows.map((item) => [
      trustedHtml(`<span class="product-drag-handle" title="拖动调整顺序">⠿ ${state.products.findIndex(row => row.id === item.id) + 1}</span>`),
      trustedHtml(`${escapeHtml(item.name || item.title || item.id)}<br><span class="muted-text">${escapeHtml(item.id)}${item.locationCode ? ` · 库位 ${escapeHtml(item.locationCode)}` : ""}</span>`),
      item.membershipGiftDays > 0 ? `${item.category} · 每件赠 ${item.membershipGiftDays} 天` : item.category || "-",
      item.purePointsOnly ? `${item.pointsPriceText || `${item.pointsPrice || 0} 积分`}（实际扣减 ${item.pointsPrice || 0} 积分/件）` : `${item.membershipGiftDays > 0 ? "活动价" : "会员价"} ${item.cashPriceText || `¥${Number(item.cashPrice || 0).toFixed(2)}`}（结算 ¥${Number(item.cashPrice || 0).toFixed(2)}） / 零售价 ${typeof item.regularPrice === "string" ? item.regularPrice || "待设置" : item.regularPrice > 0 ? `¥${Number(item.regularPrice).toFixed(2)}` : "待设置"}${item.supportsPoints ? ` / ${item.pointsPriceText || `${item.pointsPrice || 0} 积分`}（实际扣减 ${item.pointsPrice || 0} 积分/件）` : ""}`,
      item.stock ?? 0,
      item.purchaseLimit > 0 ? `每人累计 ${item.purchaseLimit} 件` : "不限购",
      badge(item.status === "on" ? "on" : item.publishedAt ? "off" : "草稿 / 已下架", item.status === "on" ? "" : "orange"),
      productActionButtons(item)
    ]), rows.map(item => `data-product-row="${escapeAttr(item.id)}" draggable="${can("product:write") && (!item.purePointsOnly || can("points_product:write"))}"`))}</section>
    <section class="panel category-management"><h2>商品分类</h2><p class="muted-text">分类有商品时，请先调整商品分类；买商品送会员为固定业务专区。</p>${state.productCategoriesError ? `<p role="alert">${escapeHtml(state.productCategoriesError)}</p>` : `<div class="category-management-list">${(state.productCategories || []).map(category => `<div class="category-management-item"><span>${escapeHtml(category.name)} <small>(${category.productCount} 件)</small></span><button type="button" class="action danger-action" data-category-delete="${escapeAttr(category.name)}" ${!can("product:write") || category.protected ? "disabled" : ""}>删除</button></div>`).join("")}</div>`}</section>
    <datalist id="product-categories">${(state.productCategories || []).map(category => `<option value="${escapeAttr(category.name)}"></option>`).join("")}</datalist>
    ${productImportView(state)}
    ${productEditor(editing, { escapeHtml, can })}
    ${can("stock:write") ? `<section class="table-panel">${simpleTable("库存变动记录", ["时间", "商品", "变动数量", "变动前", "变动后", "原因"], (state.inventoryLedger || []).slice(0, 30).map(item => [formatDateTime(item.createdAt), item.productName || item.productId, item.quantityDelta, item.stockBefore, item.stockAfter, item.reason]))}</section>` : ""}
    <section class="table-panel">${simpleTable("退款商品验收", ["退款单", "订单", "商品", "状态", "处理"], (state.refundReturns || []).map(item => [
      item.refundId, item.orderId || "-",
      trustedHtml(item.items.map(product => `${escapeHtml(product.title || product.productId)} x ${escapeHtml(product.quantity)}`).join("<br>")),
      badge(item.status), ["resolved", "closed"].includes(item.status) ? item.adminReply || "已处理" : gatedAction("stock:write", `<button class="action" data-refund-return="${escapeAttr(item.refundId)}" data-disposition="restock">本次退货全部回库</button><button class="action" data-refund-return="${escapeAttr(item.refundId)}" data-disposition="partial">分项验收</button><button class="action" data-refund-return="${escapeAttr(item.refundId)}" data-disposition="no_restock">确认不回库</button>`, "无库存权限")
    ]))}</section>
  `;
}

function pointsExchange(state) {
  const products = (state.products || []).filter((item) => item.purePointsOnly);
  return `<section class="table-panel"><div class="panel-head"><p>纯积分兑换无需会员，不支持现金补差。</p>${gatedAction("points_product:write", '<button class="action" data-product-new-pure>新增纯积分商品</button>')}</div>${simpleTable("纯积分兑换设置", ["商品", "积分价展示", "实际扣减积分/件", "库存", "状态", "操作"], products.map((item) => [item.name || item.id, item.pointsPriceText || `${item.pointsPrice || 0} 积分`, item.pointsPrice || 0, item.stock ?? 0, badge(item.status), productActionButtons(item)]))}</section>`;
}

function homeOps(state) {
  if (state.configError) return `<section class="panel" role="alert">${escapeHtml(state.configError)}，请点击刷新后重试。</section>`;
  const config = state.config || {};
  const promise = config.homeDeliveryPromise || {};
  const products = state.products || [];
  const categoryShortcuts = Array.isArray(config.homeCategoryShortcuts) && config.homeCategoryShortcuts.length ? config.homeCategoryShortcuts : [
    { key: "fruit", category: "水果", name: "水果", icon: "/assets/icons/category-fruit.png", enabled: true, sort: 0 },
    { key: "vegetable", category: "蔬菜", name: "蔬菜", icon: "/assets/icons/category-vegetable.png", enabled: true, sort: 1 },
    { key: "daily", category: "日用", name: "日用", icon: "/assets/icons/category-daily.png", enabled: true, sort: 2 },
    { key: "snack", category: "零食", name: "零食", icon: "/assets/icons/category-snack.png", enabled: true, sort: 3 },
    { key: "drink", category: "饮料", name: "饮料", icon: "/assets/icons/category-drink.png", enabled: true, sort: 4 }
  ];
  const promotionEntries = (config.homePromotionEntries || []).map(item => item.title === "新人礼包" && item.page === "membership" ? { ...item, title: "签到领金币", text: "完成签到领固定金币", page: "dailySignin" } : item);
  const field = (label, name, value, required = false) => `<label>${label}<input name="${name}" value="${escapeAttr(value || "")}" ${required ? "required" : ""}></label>`;
  return `<section class="panel"><div class="panel-head"><h2>首页运营配置</h2><span>保存后在用户首页生效</span></div>
    ${state.homeMessage ? `<p role="status">${escapeHtml(state.homeMessage)}</p>` : ""}
    <form class="admin-form" data-config-form="home"><fieldset class="editor-fields" ${can("config:write") ? "" : "disabled"}>
      <div class="editor-grid"><label>轮播图数量<select name="homeCarouselCount"><option value="3" ${(config.homeCarouselImages || []).length === 5 ? "" : "selected"}>3 张</option><option value="5" ${(config.homeCarouselImages || []).length === 5 ? "selected" : ""}>5 张</option></select></label>${field("顶部滚动公告（逗号分隔多条）", "homeServiceBadges", (config.homeServiceBadges || []).join("，"))}</div>
      <p class="muted-text">首页轮播图仅展示，不绑定商品，也不会跳转。请配置 3 张或 5 张图片。</p>
      <div class="carousel-image-editors">${carouselImageEditors(config.homeCarouselImages, config.homeBannerImage).join("")}</div>
      <h3>企业客服</h3>
      <div class="product-upload wide" data-customer-service-qr-row>
        <label>客服微信二维码地址<input name="customerServiceQrCode" value="${escapeAttr(config.customerServiceQrCode || "")}" placeholder="上传二维码或填写 HTTPS 图片地址"></label>
        <label>上传客服二维码<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-customer-service-qr-upload></label>
        <span data-customer-service-qr-message role="status">请上传企业微信“联系我”二维码原图，确保清晰且未过期。用户可点击放大后长按识别添加；下方联系按钮继续使用小程序客服。</span>
      </div>
      <h3>首页分类入口</h3><p class="muted-text">可修改首页分类名称和 Logo；“商品分类值”用于匹配商品分类，建议保持与商品分类一致。</p>
      <div class="category-shortcut-editors">${categoryShortcuts.map(homeCategoryShortcutEditor).join("")}</div>
      <h3>配送服务承诺</h3><div class="editor-grid">${field("承诺标题", "homePromiseTitle", promise.title)}${field("承诺副标题", "homePromiseSubtitle", promise.subtitle)}${field("截单说明", "homePromiseCutoffText", promise.cutoffText)}${field("配送费说明", "homePromiseDeliveryFeeText", promise.deliveryFeeText)}${field("服务范围", "homePromiseServiceAreaText", promise.serviceAreaText)}</div>
      <div class="panel-head"><h3>活动入口</h3><button class="action" type="button" data-promotion-add>新增入口</button></div>
      <div class="promotion-editors" data-promotion-rows>${promotionEntries.map(promotionEditor).join("")}</div>
      <button class="action" type="submit">保存首页配置</button><button class="action muted-action" type="reset">重置填写</button>
    </fieldset></form>${can("config:write") ? "" : `<p class="muted-text">当前角色仅可查看，保存需要配置修改权限。</p>`}</section>`;
}

function carouselImageEditors(images = [], legacyImage = "") {
  const source = Array.isArray(images) && images.length ? images : [legacyImage, "", ""];
  return Array.from({ length: 5 }, (_, index) => `<label class="wide carousel-image-row" data-home-carousel-row><span>轮播图 ${index + 1}</span><input name="homeCarouselImage" value="${escapeAttr(source[index] || "")}" placeholder="上传图片或填写 https 图片地址" ${index > 2 ? "data-carousel-optional" : "required"}><input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-home-carousel-image-upload><span data-home-carousel-upload-message role="status">${index > 2 ? "5 张模式下填写" : "必填，支持 PNG / JPEG / GIF / WebP"}</span></label>`);
}

function homeCategoryShortcutEditor(item = {}) {
  return `<div class="category-shortcut-editor" data-category-shortcut-row>
    <input type="hidden" name="categoryKey" value="${escapeAttr(item.key || "")}">
    <label>显示名称<input name="categoryName" value="${escapeAttr(item.name || item.category || "")}" maxlength="20" required></label>
    <label>商品分类值<input name="categoryValue" value="${escapeAttr(item.category || item.name || "")}" maxlength="40" required></label>
    <label>排序<input name="categorySort" type="number" min="0" max="99" value="${Number(item.sort || 0)}"></label>
    <label class="check"><input name="categoryEnabled" type="checkbox" value="${escapeAttr(item.key || "")}" ${item.enabled === false ? "" : "checked"}> 显示</label>
    <label class="wide">Logo 地址<input name="categoryIcon" value="${escapeAttr(item.icon || "")}" placeholder="上传图片或填写 /uploads/..."></label>
    <div class="product-upload wide"><label>上传分类 Logo<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" data-home-category-image-upload></label><span data-home-category-upload-message role="status">支持 PNG / JPEG / GIF / WebP，最大 10 MB</span></div>
  </div>`;
}

export function promotionEditor(item = {}) {
  const pages = [["category", "商品分类"], ["membership", "会员中心"], ["pointsExchange", "纯积分兑换"], ["earn", "赚积分"], ["dailySignin", "签到"], ["invite", "邀请好友"]];
  if (item.page && !pages.some(([page]) => page === item.page)) pages.push([item.page, item.page]);
  return `<div class="promotion-editor" data-promotion-row>
    <label>入口标题<input name="promotionTitle" value="${escapeAttr(item.title || "")}" required></label>
    <label>说明<input name="promotionText" value="${escapeAttr(item.text || "")}"></label>
    <label>跳转页面<select name="promotionPage">${pages.map(([value, label]) => `<option value="${escapeAttr(value)}" ${item.page === value ? "selected" : ""}>${escapeHtml(label)}</option>`).join("")}</select></label>
    <label>颜色<select name="promotionTone">${[["green", "绿色"], ["orange", "橙色"], ["blue", "蓝色"]].map(([value, label]) => `<option value="${value}" ${item.tone === value ? "selected" : ""}>${label}</option>`).join("")}</select></label>
    <button type="button" class="action danger-action" data-promotion-remove>移除</button>
  </div>`;
}

function users(state) {
  return `${state.userSyncMessage ? `<p class="note" role="status">${escapeHtml(state.userSyncMessage)}</p>` : ""}<section class="table-panel">${simpleTable("用户列表", ["用户", "昵称", "积分", "会员", "银豹同步", "状态", "操作"], searchRecords(state, "users", state.users || []).map((item) => [item.id, item.nickname || "-", item.points || 0, item.memberUntil ? trustedHtml(`月会员<br>${escapeHtml(formatDateTime(item.memberUntil))}`) : "-", pospalMembershipSyncCell(item), badge(item.status || "active"), userActionButtons(item)]))}</section><section class="note">“已同步”表示最近一次写入后已回查确认，时间均为北京时间；等待或重试不代表银豹已成功。点击顶部刷新可更新状态。</section>`;
}

function pospalMembershipSyncCell(item) {
  const sync = item.pospalMembershipSync;
  if (!sync) return "未入队";
  const labels = { synced: "已同步", pending: "待同步", sending: "同步中", retry: "待重试", waiting_phone: "等待手机号", skipped: "已跳过" };
  const date = value => value ? escapeHtml(new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })) : "-";
  const detail = sync.status === "synced"
    ? `确认到期 ${escapeHtml(sync.expiryDate || "-")}<br>成功 ${date(sync.lastSyncedAt)}`
    : sync.status === "retry"
      ? `${escapeHtml(sync.lastError?.message || "同步失败")}<br>下次 ${date(sync.nextAttemptAt)}`
      : sync.status === "waiting_phone" ? "需用户授权微信手机号" : `目标 ${escapeHtml(sync.expiryDate || "-")}`;
  const quota = sync.quotaRetryAt && !["synced", "waiting_phone", "skipped"].includes(sync.status) ? `<br>额度不足，暂停至 ${date(sync.quotaRetryAt)}` : "";
  return trustedHtml(`<span class="pospal-sync-cell">${badge(labels[sync.status] || sync.status, sync.status === "synced" ? "" : "orange")}<small>${detail}${quota}</small>${can("integration:write") && ["retry", "skipped"].includes(sync.status) ? `<button class="action muted-action" data-pospal-member-sync="${escapeAttr(item.id)}">重新同步</button>` : ""}</span>`);
}

function addressBook(state) {
  return `<section class="table-panel">${simpleTable("用户地址管理", ["用户", "收货人", "电话", "地址", "默认"], (state.addresses || []).map((item) => [
    item.userName || item.userId || "-",
    item.receiverName || item.name || item.contactName || "-",
    item.mobile || item.phone || item.contactPhone || "-",
    [item.province, item.city, item.district, item.detail || item.address].filter(Boolean).join(" ") || "-",
    item.isDefault ? "是" : "否"
  ]))}</section>`;
}

function inviteAudit(state) {
  return `<section class="table-panel">${simpleTable("邀请关系审计", ["邀请人", "被邀请人", "奖励", "时间"], (state.invites || []).map((item) => [item.inviterId || item.fromUserId || "-", item.inviteeId || item.toUserId || "-", item.points || item.rewardPoints || 0, formatDateTime(item.createdAt)]))}</section>`;
}

function customerTickets(state) {
  return `<section class="table-panel">${simpleTable("客服/反馈/合作/招聘工单", ["工单", "用户", "类型", "状态", "内容", "操作"], (state.tickets || []).map((item) => [item.id, item.userId || "-", item.type || "-", badge(item.status || "open", item.status === "open" ? "orange" : ""), item.status === "resolved" ? "已处理完成" : item.content || item.title || "-", gatedAction("ticket:write", `${item.linkedType === "station_exception" && !["resolved", "closed"].includes(item.status) ? `<button class="action" data-ticket-action="${escapeAttr(item.id)}" data-action-type="processing">受理 / 跟进</button>` : ""}<button class="action" data-ticket-action="${escapeAttr(item.id)}" data-action-type="${item.status === "resolved" ? "closed" : "resolved"}">${item.status === "resolved" ? "关闭" : "标记处理"}</button>`, "无工单权限")]))}</section>`;
}

function agentsPickup(state) {
  return `
    <section class="table-panel">${simpleTable("自提点与代理", ["名称", "地址", "联系人", "状态", "操作"], (state.pickupSites || []).map((item) => [
      item.name || item.id,
      item.address || "-",
      trustedHtml(`${escapeHtml(item.contactName || "-")}<br>${escapeHtml(item.contactPhone || "")}`),
      badge(item.enabled === false ? "停用" : "启用", item.enabled === false ? "orange" : ""),
      gatedAction("pickup_site:write", `<button class="action" data-pickup-action="${escapeAttr(item.id)}" data-enabled="${item.enabled === false}">${item.enabled === false ? "启用" : "停用"}</button>`, "无自提点权限")
    ]))}</section>
    <section class="panel">${createPickupSiteForm()}</section>
  `;
}

function taskReview(state) {
  return `<section class="table-panel">${simpleTable("任务提交审核", ["提交单", "用户", "任务", "状态", "奖励", "操作"], (state.taskSubmissions || []).map(item => {
    const id = escapeAttr(item.id);
    const pending = ["reviewing", "pending_review"].includes(item.status);
    const action = item.platform === "bounty_platform"
      ? `<button class="action" data-task-reconcile="${id}">平台关联核对</button>`
      : pending ? `<button class="action" data-task-review="${id}" data-review-action="approve">通过</button><button class="action danger-action" data-task-review="${id}" data-review-action="reject">拒绝</button>` : "-";
    return [item.id, item.userId, item.taskTitle || item.taskId || "-", badge(item.status, pending ? "orange" : ""), item.taskSnapshot?.rewardPoints ?? item.rewardPoints ?? 0, gatedAction("task:review", action, "无审核权限")];
  }))}</section>`;
}

function financeRefund(state) {
  const filtered = filterFinance(state);
  const tabs = [["refunds", "退款审批", filtered.refunds.length], ["withdrawals", "提现审批", filtered.withdrawals.length], ["approvals", "二级审批", filtered.approvalRequests.length]];
  const tab = tabs.some(([key]) => key === state.financeTab) ? state.financeTab : "refunds";
  return `
    ${statCards([["退款申请", (state.refunds || []).length], ["提现申请", (state.withdrawals || []).length], ["待复核", (state.approvalRequests || []).filter((item) => item.status === "pending").length], ["支付流水", (state.ledger?.paymentLedger || []).length]])}
    <section class="panel">${financeToolbar(state, escapeAttr, zh)}</section>
    <nav class="finance-tabs" aria-label="审批类型">${tabs.map(([key, label, count]) => `<button class="chip ${key === tab ? "active blue" : ""}" data-finance-tab="${key}" aria-pressed="${key === tab}">${label} (${count})</button>`).join("")}</nav>
    <section class="table-panel finance-results">${tab === "refunds" ? refundApprovalRows(filtered) : tab === "withdrawals" ? withdrawalApprovalRows(filtered) : approvalRequestsRows(filtered)}</section>
  `;
}

function ledger(state) {
  const pointRows = state.ledger?.pointLedger || [];
  const paymentRowsData = state.ledger?.paymentLedger || [];
  const reconciliation = state.ledger?.pointReconciliation;
  const issueLabels = { missing_user: "用户缺失", duplicate_key: "重复幂等键", duplicate_id: "重复流水号", missing_identity: "流水标识缺失", invalid_balance: "余额格式异常", no_history: "无历史流水", invalid_entry: "流水金额或时间异常", timestamp_tie: "同时间流水顺序待核对", broken_chain: "流水余额不连续", balance_mismatch: "余额与末笔流水不符" };
  return `
    ${paymentToolbar(state)}
    ${reconciliation ? `<section class="table-panel"><p>积分核对覆盖已保存流水，未验证期初余额。缺少历史或无法确定入账顺序时需人工核对；不会自动修改余额。</p>${simpleTable("积分余额核对", ["用户", "当前余额", "末笔余额", "流水数", "结果", "待核对原因"], reconciliation.rows.map(item => [item.userId, item.actualBalance ?? "-", item.expectedBalance ?? "-", item.entryCount, { consistent: "已存流水一致", mismatch: "发现差异", unverified: "待核对" }[item.status], item.issues.map(issue => issueLabels[issue] || issue).join("、") || "-"]))}</section>` : ""}
    <section class="table-panel">${paymentRows(paymentRowsData)}</section>
    <section class="table-panel">${simpleTable("积分流水", ["流水号", "用户", "类型", "方向", "积分", "余额", "业务单号", "幂等键"], pointRows.map((item) => [
      item.id,
      item.userId,
      zh(item.changeType, "ledgerType"),
      zh(item.direction, "direction"),
      item.points || 0,
      item.balanceAfter ?? "-",
      item.bizNo || "-",
      item.idempotencyKey || "-"
    ]))}</section>
  `;
}

function ranking(state) {
  const ranking = state.ranking || {};
  const rows = ranking.rows || [];
  return `<section class="grid-2"><article class="panel"><div class="panel-head"><h2>月榜规则</h2><span>${ranking.period || "-"}</span></div><div class="list">${infoItem("刷新频率", `每 ${ranking.refreshMinutes || state.config?.rankingRefreshMinutes || 5} 分钟`)}${infoItem("展示范围", `前 ${rows.length || 50} 名`)}</div></article><article class="table-panel">${simpleTable("排行榜", ["排名", "用户", "用户ID", "积分"], rows.map((item) => [item.rank, item.nickname, item.userId, item.score]))}</article></section>`;
}

function monthlyReward(state) {
  const config = state.config || {};
  const overview = state.monthlyPointRewardOverview || {};
  const rows = Array.isArray(overview.rows) ? overview.rows : [];
  const settlements = Array.isArray(overview.settlements) ? overview.settlements : [];
  const rules = Array.isArray(config.monthlyPointRewardRules) ? config.monthlyPointRewardRules : [];
  const approvalRequests = state.approvalRequests || [];
  const filters = state.monthlyRewardFilters || {};
  const monthValue = filters.monthKey || overview.monthKey || "";
  const thresholdOptions = [["all", "全部档位"], ...rules.map((item) => [String(item.threshold), `${item.threshold} 分档`])];
  return `
    ${statCards([["启用状态", config.monthlyPointRewardEnabled !== false ? "开启" : "关闭"], ["规则档位", `${rules.length} 档`], ["达标预览", `${overview.eligibleCount || 0} 人`], ["结算记录", `${settlements.length || overview.settledCount || 0} 条`]])}
    <section class="panel">
      <div class="panel-head"><h2>月度奖励筛选</h2><span>${overview.monthKey || "默认上月"}</span></div>
      <div class="filters">
        <input class="filter-input" type="month" value="${monthValue}" data-monthly-reward-filter data-filter-key="monthKey" data-filter-value="${monthValue}">
        ${thresholdOptions.map(([value, label]) => `<button class="chip ${String(filters.threshold || "all") === value ? "active blue" : ""}" data-monthly-reward-filter data-filter-key="threshold" data-filter-value="${value}">${label}</button>`).join("")}
      </div>
      <div class="filters">
        ${[["all", "全部状态"], ["settled", "已结算"], ["unsettled", "未结算"], ["reversed", "已追回"]].map(([value, label]) => `<button class="chip ${String(filters.settled || "all") === value ? "active orange" : ""}" data-monthly-reward-filter data-filter-key="settled" data-filter-value="${value}">${label}</button>`).join("")}
        ${gatedAction("config:write", `<button class="action" data-monthly-point-reward-settle>手动补跑结算</button>`, "无配置权限")}
      </div>
    </section>
    <section class="grid-2">
      <article class="table-panel">${simpleTable("阶梯规则", ["达标积分", "奖励积分"], rules.map((item) => [item.threshold, item.rewardPoints]))}</article>
      <article class="table-panel">${simpleTable("达标预览", ["用户", "当月入账", "达标档位", "奖励积分", "已结算"], rows.map((item) => [item.nickname || item.userId, item.totalPoints || 0, item.threshold || "-", item.rewardPoints || "-", item.settled ? "是" : "否"]))}</article>
    </section>
    <section class="table-panel">${simpleTable("结算日志", ["结算ID", "用户", "月份", "档位", "奖励", "状态", "结算时间", "操作"], settlements.map((item) => [
      item.id,
      trustedHtml(`${escapeHtml(item.nickname || item.userId)}<br><span class="muted-text">${escapeHtml(item.userId)}</span>`),
      item.monthKey || "-",
      item.threshold || "-",
      item.rewardPoints || 0,
      item.status === "reversed" ? badge("已追回", "orange") : badge("已结算"),
      formatDateTime(item.createdAt),
      item.status === "reversed"
        ? trustedHtml(`<span class="muted-text">${escapeHtml(item.reversalReason || "已追回")}</span>`)
        : (approvalRequests.find((request) => request.action === "monthly_reward.reverse" && request.targetId === item.id && request.status === "pending")
          ? badge("复核中", "orange")
          : gatedAction("approval:request", `<button class="action danger-action" data-monthly-point-reward-reverse-request="${escapeAttr(item.id)}">提交复核</button>`, "无复核权限"))
    ]))}</section>
    <section class="note">月度奖励默认按上月自动结算，追回需要先提交复核，复核通过后执行冲正。</section>
  `;
}

function permissions(state) {
  const roles = state.roles || [];
  const editing = state.editingRoleId === "new" ? { id: "new", name: "", permissions: [] } : roles.find(role => role.id === state.editingRoleId);
  return `${adminAccountsView(state)}<section class="table-panel">${state.roleMessage ? `<p role="status">${escapeHtml(state.roleMessage)}</p>` : ""}${gatedAction("role:write", '<button class="action" data-role-edit="new">新增角色</button>')}${simpleTable("角色权限矩阵", ["角色", "权限", "操作"], roles.map(role => [
    trustedHtml(`${escapeHtml(role.name || role.id)}<br><span class="muted-text">${escapeHtml(role.id)}</span>`),
    trustedHtml(`<div class="permission-list">${role.permissions.includes("*") ? "全部权限" : role.permissions.map(permission => escapeHtml(permission)).join(" / ") || "未分配权限"}</div>`),
    role.permissions.includes("*") ? "系统保留" : role.id === state.identity?.id ? "当前角色" : gatedAction("role:write", `<button class="action" data-role-edit="${escapeAttr(role.id)}">编辑权限</button>`)
  ]))}</section>
  ${editing && can("role:write") ? `<section class="panel role-editor"><div class="panel-head"><h2>编辑角色：${escapeHtml(editing.name)}</h2><button type="button" class="action muted-action" data-role-cancel>取消</button></div>
    <form class="admin-form" data-role-form="${escapeAttr(editing.id)}"><label>角色名称<input name="name" value="${escapeAttr(editing.name)}" maxlength="50" required></label>
      <div class="permission-options">${(state.permissionCatalog || []).map(permission => `<label class="check"><input type="checkbox" name="permissions" value="${escapeAttr(permission)}" ${editing.permissions.includes(permission) ? "checked" : ""}>${escapeHtml(permission)}</label>`).join("")}</div>
      <label>修改原因<input name="reason" required placeholder="填写调整权限的原因"></label><button class="action" type="submit" ${state.permissionCatalog?.length ? "" : "disabled"}>保存权限</button>
    </form></section>` : ""}`;
}

function exceptions(state) {
  return `<section class="table-panel">${simpleTable("异常补偿队列", ["异常单", "类型", "业务单号", "状态", "动作", "操作"], (state.exceptions || []).map((item) => [
    item.id,
    item.type || "-",
    item.bizNo || "-",
    badge(item.status === "pending" ? "复核中" : item.status, item.status === "pending" ? "orange" : ""),
    zh(item.action, "action"),
    item.status === "resolved" ? "-" : gatedAction("exception:write", `<button class="action danger-action" data-exception-resolve="${escapeAttr(item.id)}" data-action="${escapeAttr(item.action || "manual_compensation")}">标记补偿</button>`, "无补偿权限")
  ]))}</section>`;
}

function settings(state) {
  const config = state.config || {};
  const rulesJson = JSON.stringify(config.monthlyPointRewardRules || [
    { threshold: 500, rewardPoints: 100 },
    { threshold: 1000, rewardPoints: 300 },
    { threshold: 2000, rewardPoints: 800 },
    { threshold: 3000, rewardPoints: 1500 },
    { threshold: 5000, rewardPoints: 3000 }
  ], null, 2);
  const deliverySlots = Array.isArray(config.deliveryTimeSlots) && config.deliveryTimeSlots.length
    ? config.deliveryTimeSlots.join("\n")
    : "09:00-12:00\n14:00-18:00\n18:00-21:00";
  const deliveryTiers = JSON.stringify(config.deliveryFeeTiers || [{ minAmount: 0, fee: Number(config.deliveryFee || 0) }], null, 2);
  return `
    <div class="system-settings">
    <nav class="system-settings-nav" aria-label="设置分组">
      <a href="#settings-delivery">履约配送</a>
      <a href="#settings-finance">财务规则</a>
      <a href="#settings-picking">站点拣货</a>
      <a href="#settings-member">会员与支付</a>
      <a href="#settings-growth">邀请与签到</a>
      <a href="#settings-rewards">月度奖励</a>
    </nav>
    <section class="panel" id="settings-delivery">
      <div class="panel-head"><h2>履约配送设置</h2><span>时区：${escapeHtml(config.deliveryTimeZone || "Asia/Shanghai")}</span></div>
      <form class="config-form" data-config-form="delivery">
        <div class="settings-switches">
        <label class="check"><input name="pickupEnabled" type="checkbox" ${config.pickupEnabled !== false ? "checked" : ""}> 开启到店自提</label>
        <label class="check"><input name="deliveryEnabled" type="checkbox" ${config.deliveryEnabled !== false ? "checked" : ""}> 开启送货上门</label>
        <label class="check"><input name="deliveryFeeEnabled" type="checkbox" ${config.deliveryFeeEnabled ? "checked" : ""}> 收取配送费</label>
        </div>
        <label>配送费（元）<input name="deliveryFee" type="number" min="0" step="0.1" value="${Number(config.deliveryFee || 0)}"></label>
        <label>免配送费门槛（元）<input name="deliveryFreeThreshold" type="number" min="0" step="0.1" value="${Number(config.deliveryFreeThreshold || 0)}"></label>
        <label>每日截单小时（0-23）<input name="deliveryCutoffHour" type="number" min="0" max="23" value="${Number.isFinite(Number(config.deliveryCutoffHour)) ? Number(config.deliveryCutoffHour) : 5}"></label>
        <label class="wide">配送时间段（每行一个）<textarea name="deliveryTimeSlots" rows="4" placeholder="09:00-12:00\n14:00-18:00">${escapeHtml(deliverySlots)}</textarea></label>
        <label class="wide">配送费档位 JSON<textarea name="deliveryFeeTiersJson" rows="5" spellcheck="false">${escapeHtml(deliveryTiers)}</textarea></label>
        <p class="note wide">截单前下单按当天配送，达到截单时间后按次日配送。配送日期按 ${escapeHtml(config.deliveryTimeZone || "Asia/Shanghai")} 计算，最多保存 12 个时段。</p>
        <div class="settings-save"><span>保存本组配送方式、费用及时间段</span><button class="action" type="submit">保存配送设置</button></div>
      </form>
    </section>
    <section class="panel" id="settings-finance">
      <div class="panel-head"><h2>财务规则设置</h2><span>提现和配送完成后的结算规则</span></div>
      <form class="config-form" data-config-form="finance">
        <p class="note wide">新提现申请收取 10% 平台手续费，从提现金额中扣除并四舍五入到分。不限制每日次数和每日累计金额。渠道单笔限额与收款授权仍适用；历史提现单按原申请记录处理。</p>
        <label class="wide">小程序提现补充说明<textarea name="withdrawNotice" rows="6" maxlength="2000" placeholder="每行一条补充说明">${escapeHtml(config.withdrawNotice || "")}</textarea><small>提现页自动展示额度、每日次数、申请时间、10% 手续费及提交申请后预计 1 个工作日内到账的规则（含审核及渠道处理，周末及法定节假日顺延）。此处填写补充事项，支持换行，最多 2000 个字符。</small></label>
        <label>自动确认收货天数<input name="autoConfirmDeliveryDays" type="number" min="1" max="365" step="1" value="${Number(config.autoConfirmDeliveryDays || 7)}"></label>
        <div class="settings-save"><span>提现限制、提现说明及自动确认规则保存后立即生效</span><button class="action" type="submit">保存财务规则</button></div>
      </form>
    </section>
    <section class="panel" id="settings-picking">
      <div class="panel-head"><h2>站点拣货设置</h2><span>商品库位和条码请在商品编辑中维护</span></div>
      <form class="config-form" data-config-form="stationPicking">
        <div class="settings-switches">
        <label class="check"><input name="stationPickingEnabled" type="checkbox" ${config.stationPickingEnabled !== false ? "checked" : ""}> 开启站点拣货流程</label>
        <label class="check"><input name="stationBatchPickingEnabled" type="checkbox" ${config.stationBatchPickingEnabled !== false ? "checked" : ""}> 开启批量拣货排序</label>
        <label class="check"><input name="stationScanRequired" type="checkbox" ${config.stationScanRequired ? "checked" : ""}> 收货时必须扫码核对商品</label>
        </div>
        <label>排序方式<select name="stationSortMode"><option value="location" ${config.stationSortMode !== "createdAt" ? "selected" : ""}>按库位</option><option value="createdAt" ${config.stationSortMode === "createdAt" ? "selected" : ""}>按下单时间</option></select></label>
        <label>提货位前缀<input name="stationShelfPrefix" value="${escapeAttr(config.stationShelfPrefix || "S-")}" maxlength="12"></label>
        <label>订单保留时长（小时）<input name="stationPickupHoldHours" type="number" min="1" max="720" value="${config.stationPickupHoldHours ?? 48}"></label>
        <p class="note wide">站点端会按照商品库位排序，并展示主库位、备用库位、条码和储存类型。开启强制扫码后，拣货员必须提交每个商品的实收明细。</p>
        <div class="settings-save"><span>保存本组站点作业规则</span><button class="action" type="submit">保存拣货设置</button></div>
      </form>
    </section>
    <section class="panel" id="settings-member">
      <div class="panel-head"><h2>会员与支付设置</h2><span>纯积分兑换不允许现金补差</span></div>
      <form class="config-form" data-config-form="points">
        <fieldset class="settings-group">
        <legend>会员开通</legend>
        <label>历史会员月价（直接付费已停用）<input name="membershipMonthlyPrice" type="number" readonly min="0" step="0.01" value="${config.membershipMonthlyPrice ?? 19.9}"></label>
        <label>30 天所需积分（0 表示关闭）<input name="membershipMonthlyPoints" type="number" min="0" value="${config.membershipMonthlyPoints ?? 0}"><small>大于 0 时，用户会员页显示积分开通入口。</small></label>
        <label>历史会员积分抵现比例（已停用）<input name="membershipPointCashRate" type="number" readonly min="0" step="0.001" value="${config.membershipPointCashRate ?? 0.01}"></label>
        <label class="check wide"><input name="pointBalanceExchangeEnabled" type="checkbox" ${config.pointBalanceExchangeEnabled ? "checked" : ""}> 开放积分兑换可提现余额</label>
        <label>兑换比例（元/积分）<input name="pointBalanceExchangeRate" type="number" min="0.000001" max="1" step="0.000001" value="${config.pointBalanceExchangeRate ?? 0.1}"><small>默认 0.1，即 10 积分兑换 1 元。</small></label>
        <label>单次最低兑换积分<input name="pointBalanceExchangeMinPoints" type="number" min="1" max="1000000" step="1" value="${config.pointBalanceExchangeMinPoints ?? 100}"></label>
        </fieldset>
        <fieldset class="settings-group" id="settings-growth">
        <legend>邀请与榜单</legend>
        <label>邀请奖励（积分）<input name="inviteRewardPoints" type="number" value="${config.inviteRewardPoints ?? 0}"></label>
        <label>邀请提成（%）<input name="inviteCommissionRatePercent" type="number" value="${Math.round(Number(config.inviteCommissionRate || 0) * 100)}"></label>
        <label>榜单刷新间隔（分钟）<input name="rankingRefreshMinutes" type="number" value="${config.rankingRefreshMinutes ?? 5}"></label>
        </fieldset>
        <fieldset class="settings-group" id="settings-rewards">
        <legend>月度阶梯奖励</legend>
        <label class="check wide"><input name="monthlyPointRewardEnabled" type="checkbox" ${config.monthlyPointRewardEnabled !== false ? "checked" : ""}> 启用月度阶梯奖励</label>
        <label>月结小时（0–23）<input name="monthlyPointRewardSettlementHour" type="number" min="0" max="23" value="${config.monthlyPointRewardSettlementHour ?? 0}"></label>
        <label>月结分钟（0–59）<input name="monthlyPointRewardSettlementMinute" type="number" min="0" max="59" value="${config.monthlyPointRewardSettlementMinute ?? 10}"></label>
        <label class="wide">月度奖励规则 JSON<textarea name="monthlyPointRewardRulesJson" rows="7" spellcheck="false">${escapeHtml(rulesJson)}</textarea><small>threshold 为达标积分，rewardPoints 为奖励积分；请保留 JSON 数组格式。</small></label>
        </fieldset>
        <div class="settings-save"><span>统一保存会员、积分兑换、邀请、榜单及月度奖励设置</span><button class="action" type="submit">保存积分配置</button></div>
      </form>
    </section>
    </div>
  `;
}

function refundApprovalRows(state) {
  return simpleTable("退款审批", ["退款单", "订单", "退款商品及数量", "用户", "现金", "积分", "状态", "操作"], (state.refunds || []).map((item) => [
    item.id,
    item.orderId,
    trustedHtml((item.items || []).map(row => `${escapeHtml(row.title || row.productId)} × ${escapeHtml(row.quantity)}`).join('<br>') || '历史整单退款'),
    item.userId,
    `¥${Number(item.refundCashAmount || 0).toFixed(2)}`,
    item.refundPointAmount || 0,
    badge(item.status, item.status === "pending_review" ? "orange" : ""),
    item.status === "pending_review" ? gatedAction("approval:request", `<button class="action danger-action" data-refund-approve="${escapeAttr(item.id)}">提交复核</button>`, "无提交权限") : ["approved", "sending", "unknown", "refunding"].includes(item.status) ? gatedAction("refund:approve", `<button class="action" data-refund-query="${escapeAttr(item.id)}">查询退款结果</button>`, "无查询权限") : "-"
  ]));
}

function withdrawalApprovalRows(state) {
  return simpleTable("提现审批", ["提现单", "用户", "金额", "手续费", "状态", "操作"], (state.withdrawals || []).map((item) => [
    item.id,
    item.userId,
    `¥${Number(item.amount || 0).toFixed(2)}`,
    `¥${Number(item.fee || 0).toFixed(2)}`,
    badge(item.status, item.status === "pending_review" ? "orange" : ""),
    item.status === "pending_review" ? trustedHtml(`${gatedAction("approval:request", `<button class="action" data-withdraw-action="${escapeAttr(item.id)}" data-action-type="approve">提交通过复核</button>`, "无提交权限")} ${gatedAction("approval:request", `<button class="action danger-action" data-withdraw-action="${escapeAttr(item.id)}" data-action-type="reject">提交驳回复核</button>`, "无提交权限")}`) : item.status === "approved" ? gatedAction("withdraw:approve", `<button class="action" data-withdraw-submit="${escapeAttr(item.id)}">提交服务商</button>`, "无提现权限") : "-"
  ]));
}

function approvalRequestsRows(state) {
  return simpleTable("二级审批队列", ["审批单", "动作", "目标", "状态", "原因", "操作"], (state.approvalRequests || []).map((item) => [
    item.id,
    financeActions[item.action] || zh(item.action, "action"),
    trustedHtml(`${escapeHtml(item.targetType || "-")}<br><span class="muted-text">${escapeHtml(item.targetId || "-")}</span>${item.action === 'refund.approve' ? (() => { const refund = (state.refunds || []).find(row => row.id === item.targetId); return refund ? `<br>${(refund.items || []).map(row => `${escapeHtml(row.title || row.productId)} × ${escapeHtml(row.quantity)}`).join('<br>')}<br>退现金 ¥${Number(refund.refundCashAmount || 0).toFixed(2)}，退积分 ${Number(refund.refundPointAmount || 0)}` : ''; })() : ''}`),
    badge(item.status === "pending" ? "复核中" : item.status, item.status === "pending" ? "orange" : ""),
    item.requestReason || item.reason || "-",
    item.status === "pending" ? trustedHtml(`${gatedAction("approval:review", `<button class="action danger-action" data-approval-id="${escapeAttr(item.id)}" data-approval-action="approve">通过</button>`, "无复核权限")} ${gatedAction("approval:review", `<button class="action" data-approval-id="${escapeAttr(item.id)}" data-approval-action="reject">驳回</button>`, "无复核权限")}`) : "-"
  ]));
}

function paymentToolbar(state) {
  const filters = state.paymentFilters || {};
  return `<section class="panel"><div class="panel-head"><h2>支付筛选与补偿</h2>${gatedAction("exception:write", `<button class="action" data-cancel-payment-timeouts data-timeout-minutes="30">取消超时支付单</button>`, "无异常权限")}</div><div class="filters">${[["pending", "待回调"], ["paid", "已支付"], ["failed", "失败"], ["cancelled", "已取消"]].map(([value, label]) => `<button class="chip ${filters.paymentStatus === value ? "active blue" : ""}" data-payment-filter data-filter-key="paymentStatus" data-filter-value="${value}">${label}</button>`).join("")}${[["goods_cash", "现金购物"], ["member_open", "会员开通"], ["cash_diff", "积分补差"]].map(([value, label]) => `<button class="chip ${filters.payScene === value ? "active orange" : ""}" data-payment-filter data-filter-key="payScene" data-filter-value="${value}">${label}</button>`).join("")}</div>${state.paymentActionMessage ? `<div class="note">${escapeHtml(state.paymentActionMessage)}</div>` : ""}</section>`;
}

function paymentRows(payments) {
  return simpleTable("支付单流水", ["支付单", "用户", "场景", "渠道", "现金", "积分", "状态", "三方单号", "幂等键"], payments.map((item) => [item.payNo || item.id, item.userId || "-", zh(item.payScene, "payScene"), zh(item.channel, "channel"), `¥${Number(item.amount || 0).toFixed(1)}`, item.pointAmount || 0, badge(item.status, item.status === "paid" ? "" : "orange"), item.thirdTradeNo || "-", item.idempotencyKey || "-"]));
}

function simpleTable(title, heads, rows, rowAttributes = []) {
  return `${title ? tableHead(title) : ""}<div class="table-wrap"><table><thead><tr>${heads.map((head) => `<th>${escapeHtml(head)}</th>`).join("")}</tr></thead><tbody>${rows.length ? rows.map((row, index) => `<tr ${rowAttributes[index] || ""}>${row.map((cell) => `<td>${cell && cell.__trustedHtml ? cell.value : escapeHtml(cell)}</td>`).join("")}</tr>`).join("") : `<tr><td colspan="${heads.length}">暂无数据</td></tr>`}</tbody></table></div>`;
}

function trustedHtml(value) {
  return { __trustedHtml: true, value: String(value ?? ""), toString() { return this.value; } };
}

function tableHead(title, action = "") {
  return `<div class="panel-head"><h2>${title}</h2>${action ? `<span>${action}</span>` : ""}</div>`;
}

function statCards(items) {
  return `<section class="stats">${items.map(([label, value]) => `<article class="stat"><span>${label}</span><strong>${value}</strong></article>`).join("")}</section>`;
}

function badge(text, tone = "") {
  return trustedHtml(`<span class="status ${escapeAttr(tone)}">${escapeHtml(zh(text))}</span>`);
}

function zh(value, type = "status") {
  if (value == null || value === "") return "-";
  const text = String(value);
  return labelMaps[type]?.[text] || labelMaps.status[text] || labelMaps.action[text] || text;
}

function gatedAction(permission, html, label = "无权限") {
  if (can(permission)) return trustedHtml(html);
  return trustedHtml(`<button class="action muted-action" disabled title="缺少权限：${escapeAttr(permission)}">${escapeHtml(label)}</button>`);
}

function can(permission) {
  const permissions = currentAdminState.identity?.permissions || [];
  return permissions.includes("*") || permissions.includes(permission);
}

function permissionDenied(permission) {
  return `<section class="permission-denied"><strong>无权访问当前后台模块</strong><p>当前角色缺少权限：${permission}</p></section>`;
}

function productActionButtons(item) {
  const nextStatus = item.status === "on" ? "off" : "on";
  const writable = can("product:write") && (!item.purePointsOnly || can("points_product:write"));
  return trustedHtml(`<div class="table-actions">
    <button class="action muted-action" data-product-preview="${escapeAttr(item.id)}">预览</button>
    <button class="action" data-product-edit="${escapeAttr(item.id)}" ${writable ? "" : "disabled"} title="打开商品资料；已上架商品需先下架后保存修改">编辑</button>
    <button class="action" data-product-action="${escapeAttr(item.id)}" data-status="${nextStatus}" ${writable ? "" : "disabled"}>${item.status === "on" ? "下架" : "上架"}</button>
    ${gatedAction("stock:write", `<button class="action" data-product-stock="${escapeAttr(item.id)}">调整库存</button>`, "无库存权限")}
    <button class="action" data-product-limit="${escapeAttr(item.id)}" ${writable ? "" : "disabled"}>限购</button>
    <button class="action danger-action" data-product-delete="${escapeAttr(item.id)}" ${writable ? "" : "disabled"}>删除商品</button>
    <button class="action muted-action" data-product-position="${escapeAttr(item.id)}" ${writable ? "" : "disabled"}>调整位置</button>
  </div>`);
}

function orderActionButtons(order) {
  const actions = [];
  if (["paid","completed"].includes(order.status)) actions.push(gatedAction("order:fulfillment", `<button class="action" data-print-order-id="${escapeAttr(order.id)}">打印小票</button>`));
  if (order.status === "paid" && order.fulfillmentStatus === "pending_pickup") actions.push(gatedAction("order:fulfillment", `<button class="action" data-order-pickup-verify="${escapeAttr(order.id)}" data-pickup-code="${escapeAttr(order.pickupCode || "")}">核销自提</button>`, "无履约权限"));
  if (order.status === "paid" && order.fulfillmentStatus === "pending_ship") actions.push(gatedAction("order:fulfillment", `<button class="action" data-order-ship="${escapeAttr(order.id)}" data-staff-id="staff_001">分配配送</button>`, "无履约权限"));
  if (order.status === "paid" && order.fulfillmentStatus === "shipping") actions.push(gatedAction("order:fulfillment", `<button class="action" data-order-deliver="${escapeAttr(order.id)}">确认送达</button>`, "无履约权限"));
  return trustedHtml(`<div class="table-actions">${actions.join("") || `<button class="action muted-action" disabled>暂无操作</button>`}</div>`);
}

function userActionButtons(item) {
  return trustedHtml(`<div class="table-actions">
    ${gatedAction("approval:request", `<button class="action" data-user-points-adjust="${escapeAttr(item.id)}" data-user-points="${escapeAttr(item.points || 0)}">调积分</button>`, "无审批权限")}
    ${gatedAction("membership:manage", `<button class="action" data-user-action="${escapeAttr(item.id)}" data-action-type="extend">续 1 月（30天）</button>${item.isMember ? `<button class="action danger-action" data-user-action="${escapeAttr(item.id)}" data-action-type="reduce">减 1 月（30天）</button>` : `<button class="action danger-action" disabled title="当前用户无有效会员期限">减 1 月（30天）</button>`}`, "无会员权限")}
    ${gatedAction("customer:read", `<button class="action" data-user-action="${escapeAttr(item.id)}" data-action-type="${item.status === "disabled" ? "enable" : "disable"}">${item.status === "disabled" ? "启用" : "禁用"}</button>`, "无用户权限")}
  </div>`);
}

function createPickupSiteForm() {
  return `<div class="panel-head"><h2>新增自提点</h2></div><form class="config-form" data-pickup-create-form>
    <label>名称<input name="name" required></label>
    <label>地址<input name="address"></label>
    <label>联系人<input name="contactName"></label>
    <label>电话<input name="contactPhone"></label>
    <label class="check"><input name="enabled" type="checkbox" checked> 启用</label>
    <button class="action" type="submit">新增自提点</button>
  </form>`;
}

function createDeliveryTeamForm() {
  return `<div class="panel-head"><h2>新增配送团队</h2></div><form class="config-form" data-delivery-team-create-form>
    <label>名称<input name="name" required></label>
    <label>服务区域<input name="serviceArea"></label>
    <label class="check"><input name="enabled" type="checkbox" checked> 启用</label>
    <button class="action" type="submit">新增团队</button>
  </form>`;
}

function infoItem(label, value) {
  return `<div class="item"><strong>${label}</strong><span>${escapeHtml(value)}</span></div>`;
}

function paymentText(order) {
  if (order.paymentMode === "pure_points") return `${order.pointAmount || 0}积分`;
  if (order.paymentMode === "points_plus_cash") return `¥${Number(order.cashAmount || 0).toFixed(1)} + ${order.pointAmount || 0}积分`;
  return `¥${Number(order.cashAmount || 0).toFixed(1)}`;
}

function formatDateTime(value) {
  if (!value) return "-";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function escapeAttr(value) {
  return escapeHtml(value);
}
