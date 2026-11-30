const { publicRole, requireAdminPermission, resolveAdmin } = require("../domain/auth");
const { createException, resolveException } = require("../domain/exception-rules");
const { verifyPickup, shipOrder, deliverOrder, createDeliveryException } = require("../domain/fulfillment-rules");
const { approveRefund } = require("../domain/refund-rules");
const refundService = require("./refund-service");
const { mockOperationsEnabled, productionLike } = require("../config/runtime-safety");
const huifu = require("./withdrawal-provider/huifu-bafang");
const taskPlatform = require("./task-platform-client");
const { handleTaskCallback } = require("../domain/task-callback-rules");
const { nextId, saveState } = require("../data/store");
const { enqueueMembershipSync } = require("../domain/pospal-membership");
const {
  buildMonthlyPointRewardOverview,
  normalizeMonthlyPointRewardRules,
  reverseMonthlyPointReward,
  settleMonthlyPointRewards
} = require("./monthly-point-reward-service");
const adminRepository = require("../repositories/admin-repository");
const { reconcilePoints } = require("./point-reconciliation-service");
const ledgerRepository = require("../repositories/ledger-repository");
const inventoryRepository = require("../repositories/inventory-repository");
const refundRepository = require("../repositories/refund-repository");
const taskRepository = require("../repositories/task-repository");
const userRepository = require("../repositories/user-repository");
const { ensureAdminUsers, hashAdminPassword, publicAdmin, effectiveRole } = require("../domain/admin-accounts");

function getAdminIdentity(req, state) {
  const admin = resolveAdmin(req, state);
  return admin.ok ? { ...publicRole(admin.role), adminId: admin.adminId, admin: publicAdmin(ensureAdminUsers(state).find(item => item.id === admin.adminId)) } : null;
}

function requirePermission(req, state, permission) {
  return requireAdminPermission(req, state, permission);
}

function getSummary(state, filters = {}) {
  return {
    ...adminRepository.countSummary(state),
    analytics: buildAnalyticsSummary(state, filters)
  };
}

function buildAnalyticsSummary(state, filters = {}) {
  const orders = state.orders || [];
  const refunds = state.refundOrders || [];
  const exceptions = state.exceptions || [];
  const tasks = state.submissions || [];
  const paymentLedger = state.paymentLedger || [];
  const pointLedger = state.pointLedger || [];
  const users = state.users || [];
  const products = (state.products || []).filter(item => !item.deletedAt);
  const helpers = createDateWindowHelpers();
  const normalizedFilters = normalizeDashboardFilters(filters);
  const alertThresholds = normalizeDashboardAlertThresholds(state.config?.dashboardAlertThresholds);
  const dashboardWindow = buildDashboardWindow(normalizedFilters, helpers);
  const rangeOrders = orders.filter((item) => helpers.inRange(item, dashboardWindow.start, dashboardWindow.end));
  const rangePayments = paymentLedger.filter((item) => helpers.inRange(item, dashboardWindow.start, dashboardWindow.end));
  const rangePoints = pointLedger.filter((item) => helpers.inRange(item, dashboardWindow.start, dashboardWindow.end));
  const rangeRefunds = refunds.filter((item) => helpers.inRange(item, dashboardWindow.start, dashboardWindow.end));
  const rangeTasks = tasks.filter((item) => helpers.inRange(item, dashboardWindow.start, dashboardWindow.end));
  const rangeExceptions = exceptions.filter((item) => helpers.inRange(item, dashboardWindow.start, dashboardWindow.end));
  const selectedOrders = rangeOrders.filter((item) => matchesDashboardOrder(item, normalizedFilters));
  const selectedPayments = rangePayments.filter((item) => matchesDashboardPayment(item, normalizedFilters));
  const selectedRefunds = rangeRefunds.filter((item) => matchesDashboardRefund(item, normalizedFilters));
  const selectedTasks = rangeTasks;
  const selectedExceptions = rangeExceptions;
  const selectedPointLedger = rangePoints;
  const summarizeDashboard = (daysBack) => {
    const start = helpers.since(daysBack);
    const end = helpers.until();
    const periodOrders = orders.filter((item) => helpers.inRange(item, start, end));
    const paidOrders = periodOrders.filter((item) => ["paid", "completed", "refunding", "refunded"].includes(item.status));
    const periodPayments = paymentLedger.filter((item) => helpers.inRange(item, start, end));
    const periodPoints = pointLedger.filter((item) => helpers.inRange(item, start, end));
    const periodRefunds = refunds.filter((item) => helpers.inRange(item, start, end));
    const periodTasks = tasks.filter((item) => helpers.inRange(item, start, end));
    const periodExceptions = exceptions.filter((item) => helpers.inRange(item, start, end));
    return {
      orderCount: periodOrders.length,
      gmv: paidOrders.reduce((sum, item) => sum + Number(item.cashAmount || 0), 0),
      memberOpenCount: periodPayments.filter((item) => item.payScene === "member_open" && item.status === "paid").length,
      taskCount: periodTasks.length,
      refundCount: periodRefunds.length,
      refundCashAmount: periodRefunds.reduce((sum, item) => sum + Number(item.refundCashAmount || 0), 0),
      refundPointAmount: periodRefunds.reduce((sum, item) => sum + Number(item.refundPointAmount || 0), 0),
      exceptionCount: periodExceptions.length,
      pointNet: periodPoints.reduce((sum, item) => sum + (item.direction === "in" ? Number(item.points || 0) : -Number(item.points || 0)), 0)
    };
  };
  const summarizeUsers = (daysBack) => {
    const start = helpers.since(daysBack);
    const end = helpers.until();
    const periodUsers = users.filter((item) => helpers.inRange(item, start, end));
    const periodOrders = orders.filter((item) => helpers.inRange(item, start, end));
    const periodPayments = paymentLedger.filter((item) => helpers.inRange(item, start, end));
    const activeUserIds = new Set([
      ...periodOrders.map((item) => item.userId),
      ...periodPayments.map((item) => item.userId)
    ].filter(Boolean));
    const expiringSoonEnd = new Date(helpers.dayStart);
    expiringSoonEnd.setDate(expiringSoonEnd.getDate() + 30);
    return {
      newUsers: periodUsers.length,
      activeUsers: activeUserIds.size,
      memberOpenCount: periodPayments.filter((item) => item.payScene === "member_open" && item.status === "paid").length,
      expiringSoon: users.filter((item) => {
        if (!item.isMember || !item.memberUntil) return false;
        const date = new Date(item.memberUntil);
        return !Number.isNaN(date.getTime()) && date >= helpers.dayStart && date < expiringSoonEnd;
      }).length
    };
  };
  const summarizePoints = (daysBack) => {
    const start = helpers.since(daysBack);
    const end = helpers.until();
    const periodOrders = orders.filter((item) => item.paymentMode === "pure_points" && helpers.inRange(item, start, end));
    const periodPoints = pointLedger.filter((item) => helpers.inRange(item, start, end));
    const pointIn = periodPoints.filter((item) => item.direction === "in").reduce((sum, item) => sum + Number(item.points || 0), 0);
    const pointOut = periodPoints.filter((item) => item.direction === "out").reduce((sum, item) => sum + Number(item.points || 0), 0);
    return {
      pureOrderCount: periodOrders.length,
      purePointAmount: periodOrders.reduce((sum, item) => sum + Number(item.pointAmount || 0), 0),
      pointIn,
      pointOut,
      pointNet: pointIn - pointOut,
      deductCount: periodPoints.filter((item) => item.changeType === "order_deduct").length,
      refundPoints: periodPoints.filter((item) => item.changeType === "order_refund").reduce((sum, item) => sum + Number(item.points || 0), 0)
    };
  };
  const selected = {
    range: normalizedFilters.range,
    rangeLabel: dashboardWindow.label,
    startDate: normalizedFilters.startDate || "",
    endDate: normalizedFilters.endDate || "",
    orderStatus: normalizedFilters.orderStatus || "",
    fulfillmentStatus: normalizedFilters.fulfillmentStatus || "",
    paymentMode: normalizedFilters.paymentMode || "",
    payScene: normalizedFilters.payScene || "",
    orderCount: selectedOrders.length,
    gmv: selectedOrders.filter((item) => ["paid", "completed", "refunding", "refunded"].includes(item.status)).reduce((sum, item) => sum + Number(item.cashAmount || 0), 0),
    memberOpenCount: selectedPayments.filter((item) => item.payScene === "member_open" && item.status === "paid").length,
    taskCount: selectedTasks.length,
    refundCount: selectedRefunds.length,
    refundCashAmount: selectedRefunds.reduce((sum, item) => sum + Number(item.refundCashAmount || 0), 0),
    refundPointAmount: selectedRefunds.reduce((sum, item) => sum + Number(item.refundPointAmount || 0), 0),
    refundLinkedCount: selectedRefunds.filter((item) => Boolean(item.orderId)).length,
    exceptionCount: selectedExceptions.length,
    pointNet: selectedPointLedger.reduce((sum, item) => sum + (item.direction === "in" ? Number(item.points || 0) : -Number(item.points || 0)), 0),
    pendingPickup: selectedOrders.filter((item) => item.fulfillmentStatus === "pending_pickup").length,
    pendingShip: selectedOrders.filter((item) => item.fulfillmentStatus === "pending_ship").length,
    orderStatusCounts: countBy(selectedOrders, (item) => item.status || "unknown"),
    fulfillmentCounts: countBy(selectedOrders, (item) => item.fulfillmentStatus || "unknown"),
    paymentModeCounts: countBy(selectedOrders, (item) => item.paymentMode || "unknown"),
    paySceneCounts: countBy(selectedPayments, (item) => item.payScene || "unknown"),
    exceptionTypeCounts: countBy(selectedExceptions, (item) => item.type || "unknown")
  };
  const trends = buildDashboardTrends(helpers, filters, orders, refunds, exceptions, paymentLedger, pointLedger, tasks);
  const alerts = buildDashboardAlerts(selected, alertThresholds);
  return {
    dashboard: {
      today: summarizeDashboard(0),
      week: summarizeDashboard(6),
      month: summarizeDashboard(29),
      current: {
        pendingPickup: orders.filter((item) => item.fulfillmentStatus === "pending_pickup").length,
        pendingShip: orders.filter((item) => item.fulfillmentStatus === "pending_ship").length
      },
      selected,
      window: { start: dashboardWindow.start.toISOString(), end: dashboardWindow.end.toISOString() },
      selectedOrderIds: selectedOrders.map(item => item.id),
      series: buildDashboardSeries(dashboardWindow, selectedOrders, selectedPointLedger),
      trends,
      alerts,
      alertThresholds
    },
    users: {
      today: summarizeUsers(0),
      week: summarizeUsers(6),
      month: summarizeUsers(29),
      current: {
        totalUsers: users.length,
        memberUsers: users.filter((item) => item.isMember).length,
        normalUsers: users.filter((item) => !item.isMember).length,
        disabledUsers: users.filter((item) => item.status === "disabled").length
      }
    },
    points: {
      today: summarizePoints(0),
      week: summarizePoints(6),
      month: summarizePoints(29),
      current: {
        purePointsProducts: products.filter((item) => item.purePointsOnly).length
      }
    }
  };
}

function buildDashboardSeries(window, orders, points) {
  const start = window.start.getTime();
  const end = window.end.getTime();
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  const step = end - start <= day ? hour : Math.max(1, Math.ceil((end - start) / day / 30)) * day;
  const series = Array.from({ length: Math.ceil((end - start) / step) }, (_, index) => {
    const date = new Date(start + index * step);
    return { label: step === hour ? `${String(date.getHours()).padStart(2, "0")}:00` : `${date.getMonth() + 1}/${date.getDate()}`, orderCount: 0, gmv: 0, pointNet: 0 };
  });
  const bucket = item => series[Math.floor((new Date(item.createdAt || item.createtime || item.updatedAt || item.updated_at).getTime() - start) / step)];
  for (const order of orders) {
    const item = bucket(order);
    if (!item) continue;
    item.orderCount += 1;
    if (["paid", "completed", "refunding", "refunded"].includes(order.status)) item.gmv += Number(order.cashAmount || 0);
  }
  for (const entry of points) {
    const item = bucket(entry);
    if (item) item.pointNet += (entry.direction === "in" ? 1 : -1) * Number(entry.points || 0);
  }
  return series;
}

function buildDashboardTrends(helpers, filters, orders, refunds, exceptions, paymentLedger, pointLedger, tasks) {
  const slices = {
    today: 0,
    week: 6,
    month: 29
  };
  const normalizedFilters = normalizeDashboardFilters(filters);
  return Object.fromEntries(Object.entries(slices).map(([key, startBack]) => {
    const start = helpers.since(startBack);
    const end = helpers.until();
    const periodOrders = orders.filter((item) => helpers.inRange(item, start, end) && matchesDashboardOrder(item, normalizedFilters));
    const periodPayments = paymentLedger.filter((item) => helpers.inRange(item, start, end));
    const periodPoints = pointLedger.filter((item) => helpers.inRange(item, start, end));
    const periodRefunds = refunds.filter((item) => helpers.inRange(item, start, end));
    const periodTasks = tasks.filter((item) => helpers.inRange(item, start, end));
    const periodExceptions = exceptions.filter((item) => helpers.inRange(item, start, end));
    const paidOrders = periodOrders.filter((item) => ["paid", "completed", "refunding", "refunded"].includes(item.status));
    return [key, {
      orderCount: periodOrders.length,
      gmv: paidOrders.reduce((sum, item) => sum + Number(item.cashAmount || 0), 0),
      memberOpenCount: periodPayments.filter((item) => item.payScene === "member_open" && item.status === "paid").length,
      taskCount: periodTasks.length,
      refundCount: periodRefunds.length,
      exceptionCount: periodExceptions.length,
      pointNet: periodPoints.reduce((sum, item) => sum + (item.direction === "in" ? Number(item.points || 0) : -Number(item.points || 0)), 0)
    }];
  }));
}

function buildDashboardAlerts(selected, thresholds = normalizeDashboardAlertThresholds()) {
  const alerts = [];
  const orderCount = Math.max(1, Number(selected.orderCount || 0));
  const refundRate = Number(selected.refundCount || 0) / orderCount;
  const exceptionRate = Number(selected.exceptionCount || 0) / orderCount;
  const pendingShip = Number(selected.pendingShip || 0);
  const pendingPickup = Number(selected.pendingPickup || 0);
  if (refundRate >= thresholds.refundRate) {
    alerts.push({
      rule: "refundRate",
      tone: "red",
      title: "退款率偏高",
      text: `当前筛选范围退款率 ${Math.round(refundRate * 100)}%`,
      value: refundRate,
      threshold: thresholds.refundRate,
      drill: { type: "refunds", orderStatus: "refunded" }
    });
  }
  if (exceptionRate >= thresholds.exceptionRate) {
    alerts.push({
      rule: "exceptionRate",
      tone: "orange",
      title: "异常单偏多",
      text: `当前筛选范围异常 ${selected.exceptionCount} 条`,
      value: exceptionRate,
      threshold: thresholds.exceptionRate,
      drill: { type: "exceptions" }
    });
  }
  if (pendingShip >= thresholds.pendingShipCount) {
    alerts.push({
      rule: "pendingShipCount",
      tone: "amber",
      title: "待发货堆积",
      text: `待发货 ${pendingShip} 单，建议优先处理`,
      value: pendingShip,
      threshold: thresholds.pendingShipCount,
      drill: { type: "orders", fulfillmentStatus: "pending_ship" }
    });
  }
  if (pendingPickup >= thresholds.pendingPickupCount) {
    alerts.push({
      rule: "pendingPickupCount",
      tone: "blue",
      title: "待自提较多",
      text: `待自提 ${pendingPickup} 单，建议门店核销`,
      value: pendingPickup,
      threshold: thresholds.pendingPickupCount,
      drill: { type: "orders", fulfillmentStatus: "pending_pickup" }
    });
  }
  if (!alerts.length) {
    alerts.push({ rule: "healthy", tone: "green", title: "运行正常", text: "当前筛选范围内未发现明显预警", drill: { type: "orders" } });
  }
  return alerts;
}

function normalizeDashboardAlertThresholds(input = {}) {
  const thresholds = {
    refundRate: 0.1,
    exceptionRate: 0.08,
    pendingShipCount: 10,
    pendingPickupCount: 10
  };
  for (const key of Object.keys(thresholds)) {
    if (Number.isFinite(Number(input[key]))) thresholds[key] = Math.max(0, Number(input[key]));
  }
  return thresholds;
}

function normalizeDashboardViews(input = []) {
  return (Array.isArray(input) ? input : [])
    .map((item, index) => ({
      id: String(item.id || `view_${index + 1}`).trim(),
      name: String(item.name || "").trim(),
      filters: normalizeDashboardFilters(item.filters || {}),
      queueFilters: normalizeDashboardQueueFilters(item.queueFilters || {}),
      lastUsedAt: Number(item.lastUsedAt || 0) || 0,
      pinned: Boolean(item.pinned)
    }))
    .filter((item) => item.name);
}

function normalizeDashboardQueueFilters(filters) {
  const pick = (value, allowed) => {
    const raw = String(value || "all");
    return allowed.includes(raw) ? raw : "all";
  };
  return {
    refundType: pick(filters.refundType, ["all", "linked", "cash_only", "points_involved"]),
    exceptionType: pick(filters.exceptionType, ["all", ...Object.keys(exceptionTypeLabels())])
  };
}

function exceptionTypeLabels() {
  return {
    payment_callback_failed: true,
    payment_timeout_cancelled: true,
    point_deduct_failed: true,
    point_rollback_failed: true,
    refund_missing_linked_data: true,
    task_callback_missing_submission: true,
    delivery_exception: true,
    delivery_timeout: true,
    delivery_staff_missing: true,
    delivery_staff_unavailable: true,
    delivery_team_unavailable: true,
    inventory_shortage: true
  };
}

function normalizeDashboardFilters(filters) {
  const startDate = normalizeDashboardDate(filters.startDate);
  const endDate = normalizeDashboardDate(filters.endDate);
  const customRange = Boolean(startDate && endDate);
  const range = customRange
    ? "custom"
    : (["today", "week", "month"].includes(filters.range) ? filters.range : "month");
  const pick = (value) => (value && value !== "all" ? String(value) : "");
  return {
    range,
    startDate,
    endDate,
    orderStatus: pick(filters.orderStatus || filters.status),
    fulfillmentStatus: pick(filters.fulfillmentStatus || filters.fulfillment),
    paymentMode: pick(filters.paymentMode),
    payScene: pick(filters.payScene)
  };
}

function buildDashboardWindow(filters, helpers) {
  if (filters.range === "custom" && filters.startDate && filters.endDate) {
    const start = new Date(`${filters.startDate}T00:00:00`);
    const end = new Date(`${filters.endDate}T00:00:00`);
    end.setDate(end.getDate() + 1);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime()) && end > start) {
      return { start, end, label: `${filters.startDate} 至 ${filters.endDate}` };
    }
  }
  const rangeDays = ({ today: 0, week: 6, month: 29 })[filters.range] ?? 29;
  const start = helpers.since(rangeDays);
  const end = helpers.until();
  return {
    start,
    end,
    label: ({ today: "今日", week: "近7日", month: "近30日" })[filters.range] || "近30日"
  };
}

function normalizeDashboardDate(value) {
  const raw = String(value || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : "";
}

function matchesDashboardOrder(order, filters) {
  if (filters.orderStatus && order.status !== filters.orderStatus) return false;
  if (filters.fulfillmentStatus && order.fulfillmentStatus !== filters.fulfillmentStatus) return false;
  if (filters.paymentMode && order.paymentMode !== filters.paymentMode) return false;
  return true;
}

function matchesDashboardPayment(payment, filters) {
  if (filters.payScene && payment.payScene !== filters.payScene) return false;
  return true;
}

function matchesDashboardRefund(refund, filters) {
  if (filters.orderStatus && filters.orderStatus !== "refunded" && refund.status !== filters.orderStatus) return false;
  return true;
}

function countBy(items, getter) {
  return items.reduce((acc, item) => {
    const key = getter(item) || "unknown";
    acc[key] = (acc[key] || 0) + 1;
    return acc;
  }, {});
}

function createDateWindowHelpers() {
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const since = (days) => {
    const start = new Date(dayStart);
    start.setDate(start.getDate() - days);
    return start;
  };
  const until = () => {
    const end = new Date(dayStart);
    end.setDate(end.getDate() + 1);
    return end;
  };
  const inRange = (item, start, end) => {
    const raw = item?.createdAt || item?.createtime || item?.updatedAt || item?.updated_at;
    const date = raw ? new Date(raw) : null;
    return date && !Number.isNaN(date.getTime()) && date >= start && date < end;
  };
  return { dayStart, since, until, inRange };
}

function getLedger(state, filters = {}) {
  const ledger = ledgerRepository.getLedger(state);
  const paymentStatus = filters.paymentStatus || filters.status;
  const payScene = filters.payScene || filters.scene;
  const channel = filters.channel;
  return {
    ...ledger,
    pointReconciliation: reconcilePoints(state),
    paymentLedger: ledger.paymentLedger.filter((payment) => {
      if (paymentStatus && payment.status !== paymentStatus) return false;
      if (payScene && payment.payScene !== payScene) return false;
      if (channel && payment.channel !== channel) return false;
      return true;
    })
  };
}

function listRoles(state) {
  return adminRepository.listRoles(state);
}

function listPermissionCatalog() {
  const { createSeed } = require("../data/seed");
  return [...new Set([...createSeed().roles.flatMap(role => role.permissions), "role:read", "role:write", "admin:manage", "membership:manage"])]
    .filter(permission => permission !== "*").sort();
}

function updateRole(state, roleId, input, actor = {}) {
  const actorPermissions = actor.role?.permissions || [];
  if (!actorPermissions.includes("*") && !actorPermissions.includes("role:write")) {
    return { ok: false, status: 403, error: "缺少角色管理权限" };
  }
  const role = state.roles.find(item => item.id === roleId);
  if (!role) return { ok: false, status: 404, error: "角色不存在" };
  if (role.id === "super_admin" || role.permissions.includes("*")) {
    return { ok: false, status: 400, error: "超级管理员权限为系统保留，不可修改" };
  }
  if (role.id === actor.role.id || actor.role.roleIds?.includes(role.id)) return { ok: false, status: 400, error: "不能修改当前登录角色的权限" };
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const reason = cleanReason(input.reason);
  const catalog = listPermissionCatalog();
  if (!name || name.length > 50 || !reason || !Array.isArray(input.permissions)
    || input.permissions.some(permission => !catalog.includes(permission))) {
    return { ok: false, status: 400, error: "请填写角色名称、操作原因，并选择有效权限" };
  }
  if (!actorPermissions.includes("*") && [...role.permissions, ...input.permissions].some(permission => !actorPermissions.includes(permission))) {
    return { ok: false, status: 403, error: "不能管理超出当前角色权限范围的角色" };
  }
  const before = structuredClone(role);
  role.name = name;
  role.permissions = [...new Set(input.permissions)];
  // Keep explicit grants in config: legacy SQLite seed migrations reinsert default grants on startup.
  state.config.rolePermissionOverrides = { ...(state.config.rolePermissionOverrides || {}), [role.id]: [...role.permissions] };
  logOperation(state, actor, "role.update", "role", role.id, { before, after: structuredClone(role), reason });
  saveState();
  return { ok: true, role };
}

function listAdminUsers(state) {
  return ensureAdminUsers(state).map(account => ({ ...publicAdmin(account), role: effectiveRole(state, account) }));
}

function createRole(state, input = {}, actor = {}) {
  const permissions = actor.role?.permissions || [];
  if (!permissions.includes("*") && !permissions.includes("role:write")) return { ok: false, status: 403, error: "缺少角色管理权限" };
  const name = String(input.name || "").trim();
  if (!name || name.length > 50 || !cleanReason(input.reason) || !Array.isArray(input.permissions)
    || input.permissions.some(item => !listPermissionCatalog().includes(item))) return { ok: false, status: 400, error: "请填写名称、有效权限和原因" };
  if (!canGrantRoles(actor, [{ permissions: input.permissions }])) return { ok: false, status: 403, error: "不能授予超出当前权限范围的权限" };
  if (state.roles.some(role => role.name === name)) return { ok: false, status: 409, error: "角色名称已存在" };
  const role = { id: nextId("role"), name, permissions: [...new Set(input.permissions)] };
  state.roles.push(role);
  logOperation(state, actor, "role.create", "role", role.id, { after: structuredClone(role), reason: input.reason });
  saveState();
  return { ok: true, role };
}

function canManageAdmins(actor) { return Boolean(actor.role?.permissions?.includes("*") || actor.role?.permissions?.includes("admin:manage")); }
function canGrantRoles(actor, roles) { return actor.role?.permissions?.includes("*") || roles.every(role => role.permissions.every(permission => actor.role.permissions.includes(permission))); }

function createAdminUser(state, input = {}, actor = {}) {
  if (!canManageAdmins(actor)) return { ok: false, status: 403, error: "缺少管理员管理权限" };
  const username = String(input.username || "").trim();
  const name = String(input.name || username).trim();
  const password = String(input.password || "");
  const roleIds = [...new Set(Array.isArray(input.roleIds) ? input.roleIds.map(String) : [])];
  const accounts = ensureAdminUsers(state);
  if (!/^[a-zA-Z0-9_.-]{3,40}$/.test(username) || !name || name.length > 50 || password.length < 8 || password.length > 128 || !cleanReason(input.reason)) return { ok: false, status: 400, error: "请填写合法账号、姓名、8 至 128 位密码和原因" };
  if (accounts.some(item => [item.username.toLowerCase(), item.id.toLowerCase()].includes(username.toLowerCase()))) return { ok: false, status: 409, error: "管理员账号已存在" };
  const roles = state.roles.filter(role => roleIds.includes(role.id));
  if (!roles.length || roles.length !== roleIds.length) return { ok: false, status: 400, error: "请选择有效角色" };
  if (!canGrantRoles(actor, roles)) return { ok: false, status: 403, error: "不能授予超出当前操作者权限范围的角色" };
  const now = new Date().toISOString();
  const account = { id: nextId("admin"), username, name, passwordHash: hashAdminPassword(password), roleIds, status: "active", createdAt: now, updatedAt: now, lastLoginAt: "" };
  accounts.push(account);
  logOperation(state, actor, "admin.create", "admin", account.id, { after: publicAdmin(account), reason: cleanReason(input.reason) }); saveState();
  return { ok: true, admin: { ...publicAdmin(account), role: effectiveRole(state, account) } };
}

function updateAdminUser(state, id, input = {}, actor = {}) {
  if (!canManageAdmins(actor)) return { ok: false, status: 403, error: "缺少管理员管理权限" };
  const account = ensureAdminUsers(state).find(item => item.id === id);
  if (!account) return { ok: false, status: 404, error: "管理员不存在" };
  if (!canGrantRoles(actor, [effectiveRole(state, account)])) return { ok: false, status: 403, error: "不能管理权限高于自己的管理员" };
  if (!cleanReason(input.reason) || (input.status !== undefined && !["active", "disabled"].includes(input.status))
    || (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.trim().length > 50))
    || (input.roleIds !== undefined && !Array.isArray(input.roleIds))) return { ok: false, status: 400, error: "请填写有效姓名、状态、角色和原因" };
  const next = { ...account, roleIds: [...account.roleIds] };
  if (input.status !== undefined) next.status = input.status;
  if (input.name !== undefined) next.name = input.name.trim();
  if (Array.isArray(input.roleIds)) {
    const roleIds = [...new Set(input.roleIds.map(String))];
    const roles = state.roles.filter(role => roleIds.includes(role.id));
    if (!roles.length || roles.length !== roleIds.length || !canGrantRoles(actor, roles)) return { ok: false, status: 403, error: "角色无效或超出当前权限范围" };
    next.roleIds = roleIds;
  }
  if (id === actor.adminId && (next.status !== "active" || JSON.stringify(next.roleIds) !== JSON.stringify(account.roleIds))) return { ok: false, status: 400, error: "不能禁用或调整当前登录账号的角色" };
  if (account.status === "active" && effectiveRole(state, account).permissions.includes("*")
    && (next.status !== "active" || !effectiveRole(state, next).permissions.includes("*"))
    && !state.adminUsers.some(item => item.id !== id && item.status === "active" && effectiveRole(state, item).permissions.includes("*"))) return { ok: false, status: 400, error: "至少保留一个启用的超级管理员" };
  const before = publicAdmin(account);
  Object.assign(account, next);
  account.updatedAt = new Date().toISOString();
  if (account.status === "disabled") revokeAdminSessions(state, id);
  logOperation(state, actor, "admin.update", "admin", id, { before, after: publicAdmin(account), reason: cleanReason(input.reason) }); saveState();
  return { ok: true, admin: { ...publicAdmin(account), role: effectiveRole(state, account) } };
}

function resetAdminPassword(state, id, input = {}, actor = {}) {
  if (!canManageAdmins(actor)) return { ok: false, status: 403, error: "缺少管理员管理权限" };
  const account = ensureAdminUsers(state).find(item => item.id === id);
  const password = String(input.password || "");
  if (!account) return { ok: false, status: 404, error: "管理员不存在" };
  if (!canGrantRoles(actor, [effectiveRole(state, account)])) return { ok: false, status: 403, error: "不能重置权限高于自己的管理员密码" };
  if (password.length < 8 || password.length > 128 || !cleanReason(input.reason)) return { ok: false, status: 400, error: "请输入 8 至 128 位新密码和原因" };
  account.passwordHash = hashAdminPassword(password); account.updatedAt = new Date().toISOString();
  revokeAdminSessions(state, id);
  state.authLoginAttempts = (state.authLoginAttempts || []).filter(item => item.subjectType !== "admin" || item.subjectId !== id);
  logOperation(state, actor, "admin.reset_password", "admin", id, { reason: cleanReason(input.reason) }); saveState(); return { ok: true };
}

function deleteAdminUser(state, id, input = {}, actor = {}) {
  if (!canManageAdmins(actor)) return { ok: false, status: 403, error: "缺少管理员管理权限" };
  const accounts = ensureAdminUsers(state);
  const index = accounts.findIndex(item => item.id === id);
  if (index < 0) return { ok: false, status: 404, error: "管理员不存在" };
  const account = accounts[index];
  if (id === actor.adminId) return { ok: false, status: 400, error: "不能删除当前登录管理员" };
  if (!cleanReason(input.reason)) return { ok: false, status: 400, error: "删除管理员需要填写原因" };
  if (!canGrantRoles(actor, [effectiveRole(state, account)])) return { ok: false, status: 403, error: "不能删除权限高于自己的管理员" };
  const isSuper = effectiveRole(state, account).permissions.includes("*");
  const activeSuperCount = accounts.filter(item => item.status === "active" && effectiveRole(state, item).permissions.includes("*")).length;
  if (isSuper && activeSuperCount <= 1) return { ok: false, status: 400, error: "不能删除最后一个启用的超级管理员" };
  const before = publicAdmin(account);
  accounts.splice(index, 1);
  revokeAdminSessions(state, id);
  state.authLoginAttempts = (state.authLoginAttempts || []).filter(item => item.subjectType !== "admin" || item.subjectId !== id);
  logOperation(state, actor, "admin.delete", "admin", id, { before, reason: cleanReason(input.reason) });
  saveState();
  return { ok: true, deletedId: id };
}

function revokeAdminSessions(state, id) {
  for (const session of state.authSessions || []) if (session.subjectType === "admin" && session.subjectId === id) session.revokedAt = new Date().toISOString();
}

function listDashboardViews(state, actor = {}) {
  const roleId = actor.role?.id || actor.id || "unknown";
  return normalizeDashboardViews(state.config?.dashboardViewsByRole?.[roleId] || []);
}

function saveDashboardViews(state, input = {}, actor = {}) {
  const roleId = actor.role?.id || actor.id || "unknown";
  const views = normalizeDashboardViews(input.views || []);
  state.config.dashboardViewsByRole ||= {};
  state.config.dashboardViewsByRole[roleId] = views;
  logOperation(state, actor, "config.update", "config", `dashboard_views:${roleId}`, {
    before: {},
    after: { roleId, views },
    reason: cleanReason(input.reason || "保存仪表盘视图")
  });
  saveState();
  return { roleId, views };
}

function listExceptions(state) {
  return adminRepository.listExceptions(state);
}

function listRefunds(state) {
  return refundRepository.listAll(state);
}

function listWithdrawals(state) {
  const fields = [
    "id", "userId", "amount", "fee", "arrivalAmount", "channel", "status",
    "provider", "providerStatus", "providerMerchantOrderId", "providerOrderId",
    "providerResultCode", "providerErrorCode", "providerErrorMessage",
    "transferState", "recipientName", "submittedAt", "callbackAt", "lastQueryAt",
    "createdAt", "updatedAt"
  ];
  return (state.withdrawRequests || []).map((withdrawal) => Object.fromEntries(
    fields.filter(key => Object.prototype.hasOwnProperty.call(withdrawal, key))
      .map(key => [key, withdrawal[key]])
  ));
}

function listUsers(state) {
  const membershipJobs = state.config?.pospalIntegration?.membershipSyncJobs || {};
  return state.users.map((user) => ({
    id: user.id,
    nickname: user.nickname,
    phone: user.phone,
    role: user.role,
    memberUntil: user.memberUntil,
    points: user.points,
    withdrawableBalance: user.withdrawableBalance,
    inviteCode: user.inviteCode,
    signinStreak: user.signinStreak,
    status: user.status || "active",
    avatarUrl: user.avatarUrl,
    ...(user.createdAt ? { createdAt: user.createdAt } : {}),
    isMember: Boolean(user.memberUntil && new Date(user.memberUntil).getTime() > Date.now()),
    memberDaysLeft: user.memberUntil ? Math.max(0, Math.ceil((new Date(user.memberUntil).getTime() - Date.now()) / 86400000)) : 0,
    pospalMembershipSync: (() => {
      const job = membershipJobs[user.id];
      if (!job) return null;
      return {
        status: job.status === "synced" && job.memberUntil !== (user.memberUntil || null) ? "pending" : job.status,
        expiryDate: job.expiryDate || null,
        lastSyncedAt: job.lastSyncedAt || null, nextAttemptAt: job.nextAttemptAt || null,
        quotaRetryAt: Date.parse(state.config.pospalIntegration.membershipSyncQuotaUntil) > Date.now()
          ? state.config.pospalIntegration.membershipSyncQuotaUntil : null,
        lastError: job.lastError ? { code: job.lastError.code, message: job.lastError.message, at: job.lastError.at } : null
      };
    })()
  }));
}

function listOrders(state, options = {}) {
  const includePickupCode = options.includePickupCode === true;
  return (state.orders || []).map((order) => {
    const result = clonePlain(order);
    result.fulfillmentItems = require('../domain/refund-items').remainingItems(state, order);
    result.refundSummary = require('../domain/refund-items').summary(state, order);
    result.wechatOrderSync = require("../domain/wechat-orders").summary(state, order);
    result.shippingNotification = require("./shipping-notification-service").summary(state, order);
    // The pickup code is a bearer secret. Only fulfillment operators need it;
    // ordinary order readers must use the dedicated verification workflow.
    if (!includePickupCode) delete result.pickupCode;
    return result;
  });
}

function listAddresses(state) {
  const fields = ["id", "userId", "receiverName", "mobile", "province", "city", "district", "detail", "inServiceRange", "isDefault", "createdAt", "updatedAt"];
  return (state.addresses || []).map((address) => ({
    ...Object.fromEntries(fields.filter(key => Object.prototype.hasOwnProperty.call(address, key)).map(key => [key, address[key]])),
    userName: userRepository.findById(state, address.userId)?.nickname || address.userId || "-"
  }));
}

function listInviteAudits(state) {
  return (state.inviteRelations || []).map((relation) => {
    const inviter = userRepository.findById(state, relation.inviterUserId);
    const invitee = userRepository.findById(state, relation.inviteeUserId);
    const commissionEntries = (state.pointLedger || []).filter((entry) =>
      entry.userId === relation.inviterUserId
      && entry.changeType === "invite_commission"
      && String(entry.bizNo || "").includes(relation.inviteeUserId)
    );
    return {
      ...relation,
      inviterName: inviter?.nickname || relation.inviterUserId,
      inviterCode: inviter?.inviteCode || "",
      inviteeName: invitee?.nickname || relation.inviteeUserId,
      inviteeStatus: invitee?.status || "unknown",
      commissionPoints: commissionEntries.reduce((sum, entry) => sum + Number(entry.points || 0), 0),
      commissionCount: commissionEntries.length
    };
  });
}

function listInventoryLedger(state) {
  return inventoryRepository.listWithProduct(state);
}

function updateUser(state, userId, input = {}, actor = {}) {
  const user = userRepository.findById(state, userId);
  if (!user) return { ok: false, status: 404, error: "operation failed" };
  const membershipChange = input.memberMonths !== undefined || input.clearMember !== undefined;
  const permissions = actor.role?.permissions || [];
  if (membershipChange) {
    if (!permissions.includes("*") && !permissions.includes("membership:manage")) return { ok: false, status: 403, error: "缺少会员管理权限" };
    if (!cleanReason(input.reason) || typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim()) return { ok: false, status: 400, error: "会员调整需要原因和幂等标识" };
    if ((input.memberMonths !== undefined && (!Number.isInteger(input.memberMonths) || input.memberMonths === 0 || input.memberMonths < -12 || input.memberMonths > 12))
      || (input.clearMember !== undefined && input.clearMember !== true) || (input.memberMonths && input.clearMember)) return { ok: false, status: 400, error: "会员调整月数应为 -12 至 12 且不能为 0，不能同时清除会员" };
    const previous = state.adminOperationLogs.find(item => item.action === "user.update" && item.idempotencyKey === input.idempotencyKey);
    if (previous) return previous.targetId === userId && previous.detail.memberMonths === input.memberMonths && previous.detail.clearMember === input.clearMember
      ? { ok: true, user, idempotent: true } : { ok: false, status: 409, error: "请求标识已被其他调整使用" };
  }
  if ((input.status !== undefined || input.nickname !== undefined || input.phone !== undefined) && !permissions.includes("*") && !permissions.includes("customer:read")) return { ok: false, status: 403, error: "缺少用户管理权限" };
  const before = { ...user };

  if (["active", "disabled"].includes(input.status)) user.status = input.status;
  if (typeof input.nickname === "string" && input.nickname.trim()) user.nickname = input.nickname.trim();
  if (typeof input.phone === "string") user.phone = input.phone.trim();
  if (Number.isFinite(Number(input.memberMonths)) && Number(input.memberMonths) !== 0) {
    const months = Math.trunc(Number(input.memberMonths));
    const now = new Date();
    const currentUntil = user.memberUntil ? new Date(user.memberUntil) : null;
    if (months > 0) {
      const until = currentUntil && currentUntil > now ? currentUntil : now;
      until.setTime(until.getTime() + months * 30 * 86400000);
      user.role = "member";
      user.memberUntil = until.toISOString();
    } else if (currentUntil && currentUntil > now) {
      const reducedUntil = new Date(Math.max(now.getTime(), currentUntil.getTime() + months * 30 * 86400000));
      if (reducedUntil.getTime() <= now.getTime()) {
        user.role = "normal";
        user.memberUntil = null;
      } else {
        user.role = "member";
        user.memberUntil = reducedUntil.toISOString();
      }
    } else {
      return { ok: false, status: 400, error: "当前用户没有可扣减的有效会员期限" };
    }
  }
  if (input.clearMember === true) {
    user.role = "normal";
    user.memberUntil = null;
  }
  user.status ||= "active";
  if (before.memberUntil !== user.memberUntil) {
    enqueueMembershipSync(state, user, "admin_membership_adjustment");
  }

  logOperation(state, actor, "user.update", "user", user.id, { before, after: { ...user }, reason: cleanReason(input.reason), idempotencyKey: input.idempotencyKey, memberMonths: input.memberMonths, clearMember: input.clearMember });
  saveState();
  return { ok: true, user };
}

function listTickets(state) {
  return (state.operationTickets || []).map((ticket) => ({
    ...ticket,
    userName: userRepository.findById(state, ticket.userId)?.nickname || ticket.userId || "-"
  }));
}

function updateTicket(state, ticketId, input = {}, actor = {}) {
  const ticket = (state.operationTickets || []).find((item) => item.id === ticketId);
  if (!ticket) return { ok: false, status: 404, error: "operation failed" };
  if (ticket.linkedType === "refund_return" && input.status && input.status !== ticket.status) return { ok: false, status: 409, error: "退货库存工单请在商品库存页验收处理，不能通过普通工单关闭或重开" };
  if (ticket.linkedType === "station_exception" && ["resolved", "closed"].includes(input.status)) {
    const order = state.orders.find(item => item.id === ticket.linkedId);
    if (order?.status === "paid" && ["exception", "picking"].includes(order.stationStatus)) return { ok: false, status: 409, error: "请由站点重新核对收货或完成退款后关闭异常工单" };
  }
  const before = { ...ticket };
  if (["open", "processing", "resolved", "closed"].includes(input.status)) ticket.status = input.status;
  if (typeof input.adminReply === "string") ticket.adminReply = input.adminReply.trim();
  ticket.handledByRoleId = actor.role?.id || actor.id || ticket.handledByRoleId || "";
  ticket.updatedAt = new Date().toISOString();
  logOperation(state, actor, "ticket.update", "ticket", ticket.id, { before, after: ticket, reason: cleanReason(input.reason) });
  saveState();
  return { ok: true, ticket };
}

function updateConfig(state, input, actor = {}) {
  const { activeConfig, retiredAdKeys } = require("../config/active-config");
  if (Object.keys(input).some(key => retiredAdKeys.has(key))) return { ok: false, status: 410, error: "广告配置已下线" };
  if (Object.hasOwn(input, "coinSignin")) {
    const error = require("./coin-signin-config").validate(input.coinSignin);
    if (error) return { ok: false, status: 400, error };
  }
  if (Object.prototype.hasOwnProperty.call(input, "deliveryTimeSlots")) {
    const slots = input.deliveryTimeSlots;
    if (!Array.isArray(slots) || !slots.length || slots.length > 12 || slots.some(slot => typeof slot !== "string" || !/^(?:[01]\d|2[0-3]):[0-5]\d-(?:[01]\d|2[0-3]):[0-5]\d$/.test(slot.trim()) || slot.trim().slice(0, 5) >= slot.trim().slice(6))) {
      return { ok: false, status: 400, error: "请填写 1 至 12 个有效配送时段（HH:mm-HH:mm，结束晚于开始）" };
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, "deliveryFeeTiers")) {
    const tiers = input.deliveryFeeTiers;
    const valid = Array.isArray(tiers) && tiers.length >= 1 && tiers.length <= 12
      && tiers.every(item => Number.isFinite(Number(item?.minAmount)) && Number(item.minAmount) >= 0
        && Number.isFinite(Number(item?.fee)) && Number(item.fee) >= 0)
      && tiers.map(item => Number(item.minAmount)).every((value, index, values) => index === 0 || value > values[index - 1])
      && Number(tiers[0]?.minAmount) === 0;
    if (!valid) return { ok: false, status: 400, error: "配送费档位必须从 0 元起按递增金额配置" };
  }
  if (Object.prototype.hasOwnProperty.call(input, "homeCategoryShortcuts")) {
    const shortcuts = input.homeCategoryShortcuts;
    const valid = Array.isArray(shortcuts) && shortcuts.length >= 1 && shortcuts.length <= 8
      && shortcuts.every((item, index) => {
        const name = String(item?.name || "").trim();
        const category = String(item?.category || "").trim();
        const key = String(item?.key || `category-${index}`).trim();
        const icon = String(item?.icon || "").trim();
        return name && category && key && (!icon || ((/^\/(assets|uploads)\/[\w.%/-]+$/.test(icon) && !icon.includes("..")) || /^https?:\/\/[^\s"'<>\\]+$/i.test(icon)));
      }) && new Set(shortcuts.map((item, index) => String(item?.key || `category-${index}`).trim())).size === shortcuts.length;
    if (!valid) return { ok: false, status: 400, error: "首页分类至少需要 1 项，最多 8 项，且名称、分类、Logo 和标识必须有效" };
  }
  if (Object.prototype.hasOwnProperty.call(input, "homeCarouselImages")) {
    const images = input.homeCarouselImages;
    const validImage = image => (typeof image === "string" && ((/^\/(assets|uploads)\/[\w.%/-]+$/.test(image) && !image.includes("..")) || /^https?:\/\/[^\s"'<>\\]+$/i.test(image)));
    if (!Array.isArray(images) || ![3, 5].includes(images.length) || images.some(image => !validImage(String(image).trim()))) {
      return { ok: false, status: 400, error: "首页轮播图必须配置 3 张或 5 张有效图片" };
    }
  }
  if (Object.prototype.hasOwnProperty.call(input, "customerServiceQrCode")) {
    const image = String(input.customerServiceQrCode || "").trim();
    const validImage = !image || ((/^\/(assets|uploads)\/[\w.%/-]+$/.test(image) && !image.includes("..")) || /^https:\/\/[^\s"'<>\\]+$/i.test(image));
    if (!validImage) return { ok: false, status: 400, error: "企业客服二维码必须是 HTTPS 地址或已上传图片" };
  }
  if (Object.prototype.hasOwnProperty.call(input, "withdrawNotice")) {
    if (typeof input.withdrawNotice !== "string" || input.withdrawNotice.trim().length > 2000) {
      return { ok: false, status: 400, error: "提现说明必须为文本且最多 2000 个字符" };
    }
  }
  const numericRules = {
    membershipMonthlyPrice: value => value >= 0,
    membershipMonthlyPoints: value => Number.isInteger(value) && value >= 0,
    membershipPointCashRate: value => value > 0,
    pointBalanceExchangeRate: value => value > 0 && value <= 1,
    pointBalanceExchangeMinPoints: value => Number.isInteger(value) && value >= 1 && value <= 1000000,
    deliveryFee: value => value >= 0,
    deliveryFreeThreshold: value => value >= 0,
    deliveryCutoffHour: value => Number.isInteger(value) && value >= 0 && value <= 23,
    rankingRefreshMinutes: value => value > 0,
    inviteRewardPoints: value => Number.isInteger(value) && value >= 0,
    inviteCommissionRate: value => value >= 0 && value <= 1,
    monthlyPointRewardSettlementHour: value => Number.isInteger(value) && value >= 0 && value <= 23,
    monthlyPointRewardSettlementMinute: value => Number.isInteger(value) && value >= 0 && value <= 59,
    withdrawMinAmount: value => value === 0,
    withdrawMaxAmount: value => value === 0,
    withdrawFeeRate: value => value === require("../config/withdrawal-notice").withdrawalPolicy.withdrawFeeRate,
    paymentTimeoutMinutes: value => value === 0 || value >= 1,
    stationPickupHoldHours: value => Number.isInteger(value) && value >= 1 && value <= 720,
    cashOrderMaxAmount: value => value > 0,
    cashDailyMaxAmount: value => value > 0,
    withdrawDailyCountLimit: value => value === 0,
    withdrawDailyAmountLimit: value => value === 0,
    autoConfirmDeliveryDays: value => Number.isInteger(value) && value >= 1 && value <= 365
  };
  for (const [key, validate] of Object.entries(numericRules)) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const value = Number(input[key]);
    if (!Number.isFinite(value) || !validate(value)) return { ok: false, status: 400, error: `${key} 配置无效` };
  }
  const before = { ...state.config };
  if (Object.hasOwn(input, "coinSignin")) state.config.coinSignin = structuredClone(input.coinSignin);
  const booleanKeys = ["pickupEnabled", "deliveryEnabled", "deliveryFeeEnabled", "stationPickingEnabled", "stationBatchPickingEnabled", "stationScanRequired", "pointBalanceExchangeEnabled"];
  const numberKeys = [
    "membershipMonthlyPrice",
    "membershipMonthlyPoints",
    "membershipPointCashRate",
    "pointBalanceExchangeRate",
    "pointBalanceExchangeMinPoints",
    "deliveryFee",
    "deliveryFreeThreshold",
    "deliveryCutoffHour",
    "rankingRefreshMinutes",
    "inviteRewardPoints",
    "inviteCommissionRate",
    "monthlyPointRewardSettlementHour",
    "monthlyPointRewardSettlementMinute",
    "withdrawFeeRate",
    "paymentTimeoutMinutes",
    "stationPickupHoldHours",
    "cashOrderMaxAmount",
    "cashDailyMaxAmount",
    "withdrawDailyCountLimit",
    "withdrawDailyAmountLimit",
    "autoConfirmDeliveryDays"
  ];
  const textKeys = ["homeBannerTitle", "homeBannerSubtitle", "homeBannerProductId", "customerServiceQrCode", "stationSortMode", "stationShelfPrefix", "withdrawNotice"];
  delete state.config.withdrawMinAmount;
  delete state.config.withdrawMaxAmount;
  Object.assign(state.config, require("../config/withdrawal-notice").withdrawalPolicy);

  for (const key of booleanKeys) {
    if (Object.prototype.hasOwnProperty.call(input, key)) state.config[key] = Boolean(input[key]);
  }
  for (const key of numberKeys) {
    if (Object.prototype.hasOwnProperty.call(input, key) && Number.isFinite(Number(input[key]))) {
      const value = Number(input[key]);
      state.config[key] = key === "deliveryCutoffHour"
        ? Math.min(23, Math.max(0, Math.trunc(value)))
        : key === "deliveryFee"
          ? Math.max(0, value)
          : key === "stationPickupHoldHours"
            ? Math.min(720, Math.max(1, Math.trunc(value)))
          : value;
    }
  }
  for (const key of textKeys) {
    if (typeof input[key] === "string") state.config[key] = input[key].trim();
  }
  state.config.withdrawNotice = require("../config/withdrawal-notice").withdrawalNotice(state.config.withdrawNotice);
  if (Object.prototype.hasOwnProperty.call(input, "stationSortMode") && !["location", "createdAt"].includes(String(input.stationSortMode))) {
    state.config.stationSortMode = "location";
  }
  if (Object.prototype.hasOwnProperty.call(input, "stationShelfPrefix")) {
    state.config.stationShelfPrefix = String(input.stationShelfPrefix || "S-").trim().slice(0, 12) || "S-";
  }
  if (typeof input.homeBannerImage === "string") {
    const image = input.homeBannerImage.trim();
    if (!image) state.config.homeBannerImage = "";
    else if ((/^\/(assets|uploads)\/[\w.%/-]+$/.test(image) && !image.includes("..")) || /^https?:\/\/[^\s"'<>\\]+$/i.test(image)) {
      state.config.homeBannerImage = image;
    }
  }
  if (Array.isArray(input.homeCarouselImages)) state.config.homeCarouselImages = input.homeCarouselImages.map(image => String(image).trim());
  if (Array.isArray(input.deliveryTimeSlots)) {
    state.config.deliveryTimeSlots = input.deliveryTimeSlots
      .map(String)
      .map(item => item.trim())
      .filter(item => /^(?:[01]\d|2[0-3]):[0-5]\d\s*-\s*(?:[01]\d|2[0-3]):[0-5]\d$/.test(item))
      .slice(0, 12);
  }
  if (Array.isArray(input.deliveryFeeTiers)) {
    state.config.deliveryFeeTiers = input.deliveryFeeTiers.map(item => ({
      minAmount: Math.round(Number(item.minAmount) * 100) / 100,
      fee: Math.round(Number(item.fee) * 100) / 100
    }));
  }
  if (Array.isArray(input.deliveryServiceAreaKeywords)) {
    state.config.deliveryServiceAreaKeywords = input.deliveryServiceAreaKeywords
      .map(value => String(value).trim().slice(0, 80)).filter(Boolean).slice(0, 50);
  }
  if (Object.prototype.hasOwnProperty.call(input, "deliveryRequireSavedAddress")) {
    state.config.deliveryRequireSavedAddress = Boolean(input.deliveryRequireSavedAddress);
  }
  if (Array.isArray(input.homeServiceBadges)) {
    state.config.homeServiceBadges = input.homeServiceBadges.map(String).map((item) => item.trim()).filter(Boolean);
  }
  if (Array.isArray(input.homeCategoryShortcuts)) {
    const shortcuts = input.homeCategoryShortcuts.map((item, index) => {
      const name = String(item?.name || "").trim().slice(0, 20);
      const category = String(item?.category || "").trim().slice(0, 40);
      const key = String(item?.key || `category-${index}`).trim().slice(0, 40);
      const icon = String(item?.icon || "").trim();
      const sort = Number.isFinite(Number(item?.sort)) ? Math.max(0, Math.min(99, Math.trunc(Number(item.sort)))) : index;
      const validIcon = !icon || ((/^\/(assets|uploads)\/[\w.%/-]+$/.test(icon) && !icon.includes("..")) || /^https?:\/\/[^\s"'<>\\]+$/i.test(icon));
      return { key, category, name, icon, sort, enabled: item?.enabled !== false, validIcon };
    }).filter(item => item.name && item.category && item.key && item.validIcon).map(({ validIcon, ...item }) => item);
    if (shortcuts.length >= 1 && shortcuts.length <= 8 && new Set(shortcuts.map(item => item.key)).size === shortcuts.length) {
      state.config.homeCategoryShortcuts = shortcuts.sort((a, b) => a.sort - b.sort);
    } else {
      return { ok: false, status: 400, error: "首页分类至少需要 1 项，最多 8 项，且名称、分类和值必须有效" };
    }
  }
  if (Array.isArray(input.homePromotionEntries)) {
    state.config.homePromotionEntries = input.homePromotionEntries
      .map((item) => ({
        title: String(item.title || "").trim(),
        text: String(item.text || "").trim(),
        tone: String(item.tone || "green").trim(),
        page: String(item.page || "category").trim()
      }))
      .filter((item) => item.title && item.page !== "signin");
  }
  if (typeof input.monthlyPointRewardRulesJson === "string") {
    state.config.monthlyPointRewardRules = normalizeMonthlyPointRewardRules(parseJsonArray(input.monthlyPointRewardRulesJson, state.config.monthlyPointRewardRules));
  } else if (Array.isArray(input.monthlyPointRewardRules)) {
    state.config.monthlyPointRewardRules = normalizeMonthlyPointRewardRules(input.monthlyPointRewardRules);
  }
  delete state.config.monthlyPointRewardRulesJson;
  if (typeof input.monthlyPointRewardEnabled === "boolean") {
    state.config.monthlyPointRewardEnabled = input.monthlyPointRewardEnabled;
  }
  if (input.homeDeliveryPromise && typeof input.homeDeliveryPromise === "object") {
    state.config.homeDeliveryPromise = {
      ...(state.config.homeDeliveryPromise || {}),
      ...Object.fromEntries(Object.entries(input.homeDeliveryPromise).map(([key, value]) => [key, String(value || "").trim()]))
    };
  }
  if (input.dashboardAlertThresholds && typeof input.dashboardAlertThresholds === "object") {
    state.config.dashboardAlertThresholds = normalizeDashboardAlertThresholds(input.dashboardAlertThresholds);
  }
  state.config.purePointsNoCashTopup = true;

  logOperation(state, actor, "config.update", "config", "system", { before, after: state.config, reason: cleanReason(input.reason) });
  saveState();
  return activeConfig(state.config);
}

function parseJsonArray(value, fallback = []) {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function updateProduct(state, productId, input, actor = {}) {
  return require("./product-admin-service").updateProduct(state, productId, input, actor, logOperation);
}

function createProduct(state, input, actor = {}) {
  return require("./product-admin-service").createProduct(state, input, actor, logOperation);
}

function listTaskSubmissions(state) {
  return state.submissions.map((submission) => {
    const task = taskRepository.findById(state, submission.taskId) || submission.taskSnapshot || {};
    const user = userRepository.findById(state, submission.userId);
    return {
      ...submission,
      taskTitle: task?.title || submission.taskId,
      rewardPoints: task?.rewardPoints || 0,
      userName: user?.nickname || submission.userId
    };
  });
}

function reviewTaskSubmission(state, submissionId, status, remarks, actor = {}) {
  if (productionLike() && !mockOperationsEnabled() && !taskPlatform.isConfigured()) return { ok: false, status: 503, error: "任务平台未配置，暂不能人工审核任务" };
  if (state.submissions.find(item => item.id === submissionId)?.platform === "bounty_platform") return { ok: false, status: 409, error: "平台交单请使用平台关联核对，以真实审核结果发奖" };
  const result = handleTaskCallback(state, { submissionId, status, remarks });
  if (!result.ok) return result;
  logOperation(state, actor, `task.${status}`, "task_submission", submissionId, { remarks });
  saveState();
  return result;
}

function approveWithdrawal(state, withdrawalId, actor = {}, reason = "") {
  const withdrawal = state.withdrawRequests.find((item) => item.id === withdrawalId);
  if (!withdrawal) return { ok: false, status: 404, error: "operation failed" };
  if (withdrawal.status !== "pending_review") return { ok: false, status: 400, error: "operation failed" };

  if (String(process.env.TGG_STORE_DRIVER || "json") === "pg"
    && process.env.TGG_TEST_BYPASS_ENABLED !== "1"
    && !huifu.isConfigured()) {
    return { ok: false, status: 503, error: "提现通道未配置，请联系管理员" };
  }

  // Production approval authorizes provider submission; never post a payout
  // ledger before the provider reports a terminal success.
  if (!mockOperationsEnabled()) {
    withdrawal.status = "approved";
    withdrawal.providerStatus = "APPROVED";
    withdrawal.updatedAt = new Date().toISOString();
    logOperation(state, actor, "withdrawal.approve", "withdrawal", withdrawal.id, { amount: withdrawal.amount, reason: cleanReason(reason), awaitingProviderSubmission: true });
    saveState();
    return { ok: true, withdrawal, awaitingProvider: true };
  }

  const now = new Date().toISOString();
  withdrawal.status = process.env.HF_BASE_URL ? "processing" : "success";
  withdrawal.providerStatus = process.env.HF_BASE_URL ? "PROCESSING" : "MOCK_SUCCESS";
  withdrawal.updatedAt = now;
  ledgerRepository.addWithdrawableEntry(state, {
    id: nextId("wlg"),
    userId: withdrawal.userId,
    changeType: "withdraw_payout",
    direction: "out",
    amount: withdrawal.arrivalAmount ?? withdrawal.amount,
    balanceAfter: userRepository.findById(state, withdrawal.userId)?.withdrawableBalance || 0,
    bizNo: withdrawal.id,
    idempotencyKey: `${withdrawal.id}:payout`,
    createdAt: now
  });
  logOperation(state, actor, "withdrawal.approve", "withdrawal", withdrawal.id, { amount: withdrawal.amount, reason: cleanReason(reason) });
  saveState();
  return { ok: true, withdrawal };
}

function rejectWithdrawal(state, withdrawalId, reason, actor = {}) {
  const withdrawal = state.withdrawRequests.find((item) => item.id === withdrawalId);
  if (!withdrawal) return { ok: false, status: 404, error: "operation failed" };
  if (withdrawal.status !== "pending_review") return { ok: false, status: 400, error: "operation failed" };

  const user = userRepository.findById(state, withdrawal.userId);
  if (!user) return { ok: false, status: 400, error: "operation failed" };

  const now = new Date().toISOString();
  user.withdrawableBalance = roundMoney((user.withdrawableBalance || 0) + withdrawal.amount);
  withdrawal.status = "rejected";
  withdrawal.reason = reason || "";
  withdrawal.updatedAt = now;
  ledgerRepository.addWithdrawableEntry(state, {
    id: nextId("wlg"),
    userId: user.id,
    changeType: "withdraw_unfreeze",
    direction: "in",
    amount: withdrawal.amount,
    balanceAfter: user.withdrawableBalance,
    bizNo: withdrawal.id,
    idempotencyKey: `${withdrawal.id}:reject`,
    createdAt: now
  });
  logOperation(state, actor, "withdrawal.reject", "withdrawal", withdrawal.id, { reason });
  saveState();
  return { ok: true, withdrawal };
}

function listPickupSites(state) {
  return state.pickupSites;
}

function listDeliveryTeams(state) {
  return state.deliveryTeams.map((team) => ({
    ...team,
    staff: state.deliveryStaff.filter((staff) => staff.teamId === team.id)
  }));
}

function createPickupSite(state, input = {}, actor = {}) {
  const name = String(input.name || "").trim();
  const address = String(input.address || "").trim();
  if (!name || !address) return { ok: false, status: 400, error: "operation failed" };
  const site = {
    id: input.id || nextId("site"),
    name,
    address,
    contactName: String(input.contactName || "agent").trim(),
    contactPhone: String(input.contactPhone || "").trim(),
    enabled: input.enabled !== false,
    verifyMode: input.verifyMode || "pickup_code"
  };
  state.pickupSites.unshift(site);
  logOperation(state, actor, "pickup_site.create", "pickup_site", site.id, { after: site, reason: cleanReason(input.reason) });
  saveState();
  return { ok: true, site };
}

function updatePickupSite(state, siteId, input = {}, actor = {}) {
  const site = state.pickupSites.find((item) => item.id === siteId);
  if (!site) return { ok: false, status: 404, error: "operation failed" };
  const before = { ...site };
  for (const key of ["name", "address", "contactName", "contactPhone", "verifyMode"]) {
    if (typeof input[key] === "string" && input[key].trim()) site[key] = input[key].trim();
  }
  if (typeof input.enabled === "boolean") site.enabled = input.enabled;
  logOperation(state, actor, "pickup_site.update", "pickup_site", site.id, { before, after: site, reason: cleanReason(input.reason) });
  saveState();
  return { ok: true, site };
}

function createDeliveryTeam(state, input = {}, actor = {}) {
  const name = String(input.name || "").trim();
  if (!name) return { ok: false, status: 400, error: "operation failed" };
  const team = {
    id: input.id || nextId("team"),
    name,
    serviceArea: String(input.serviceArea || "campus 5km").trim(),
    enabled: input.enabled !== false
  };
  state.deliveryTeams.unshift(team);
  logOperation(state, actor, "delivery_team.create", "delivery_team", team.id, { after: team, reason: cleanReason(input.reason) });
  saveState();
  return { ok: true, team };
}

function updateDeliveryTeam(state, teamId, input = {}, actor = {}) {
  const team = state.deliveryTeams.find((item) => item.id === teamId);
  if (!team) return { ok: false, status: 404, error: "operation failed" };
  const before = { ...team };
  for (const key of ["name", "serviceArea"]) {
    if (typeof input[key] === "string" && input[key].trim()) team[key] = input[key].trim();
  }
  if (typeof input.enabled === "boolean") team.enabled = input.enabled;
  logOperation(state, actor, "delivery_team.update", "delivery_team", team.id, { before, after: team, reason: cleanReason(input.reason) });
  saveState();
  return { ok: true, team };
}

function listOrderStatusLogs(state) {
  return state.orderStatusLogs;
}

function listOperationLogs(state) {
  return state.adminOperationLogs;
}

function listApprovalRequests(state) {
  return state.adminApprovalRequests || [];
}

function requestApproval(state, input, actor = {}) {
  const action = String(input.action || "");
  const targetType = String(input.targetType || "");
  const targetId = String(input.targetId || "");
  const reason = cleanReason(input.reason);
  if (!action || !targetType || !targetId) return { ok: false, status: 400, error: "operation failed" };
  if (!isSupportedApprovalAction(action, targetType)) return { ok: false, status: 400, error: "operation failed" };
  const suppliedKey = input.idempotencyKey;
  if (suppliedKey !== undefined && (typeof suppliedKey !== "string" || !suppliedKey.trim() || suppliedKey.length > 128)) return { ok: false, status: 400, error: "审批幂等键必须是 1 至 128 字符的字符串" };
  const requestedByRoleId = actor.role?.id || actor.id || "unknown";
  if (suppliedKey) {
    const prior = (state.adminApprovalRequests || []).find(item => item.idempotencyKey === suppliedKey);
    if (prior) {
      const rawDelta = input.payload?.pointsDelta ?? input.pointsDelta;
      // Replay checks the original intent without revalidating today's balance.
      const numericDelta = (typeof rawDelta === "number" || typeof rawDelta === "string" && /^[+-]?\d+$/.test(rawDelta.trim())) ? Number(rawDelta) : NaN;
      const same = prior.action === action && prior.targetType === targetType && prior.targetId === targetId && prior.requestedByRoleId === requestedByRoleId && prior.requestReason === reason && (action !== "points.adjust" || Number.isSafeInteger(numericDelta) && numericDelta !== 0 && prior.payload.pointsDelta === numericDelta);
      if (!same) return { ok: false, status: 409, error: "审批幂等键已用于不同操作，请核对原申请" };
      return { ok: true, approvalRequest: prior, idempotent: true };
    }
  }

  const targetCheck = assertApprovalTarget(state, action, targetId, input);
  if (!targetCheck.ok) return targetCheck;

  const existing = (state.adminApprovalRequests || []).find((item) => item.action === action && item.targetId === targetId && item.status === "pending");
  if (existing) {
    if (suppliedKey && existing.idempotencyKey !== suppliedKey) return { ok: false, status: 409, error: "已有待复核申请，请先查看原申请结果" };
    if (action === "points.adjust" && existing.payload.pointsDelta !== targetCheck.payload.pointsDelta) return { ok: false, status: 409, error: "该用户已有不同积分调整待复核，请先处理原申请" };
    return { ok: true, approvalRequest: existing, idempotent: true };
  }
  const idempotencyKey = suppliedKey || nextId("approval_key");

  const now = new Date().toISOString();
  const approvalRequest = {
    id: nextId("apr"),
    requestType: "sensitive_operation",
    action,
    targetType,
    targetId,
    status: "pending",
    requestReason: reason,
    reviewReason: "",
    requestedByRoleId,
    reviewedByRoleId: "",
    payload: { ...(input.payload || {}), ...(targetCheck.payload || {}), reason, targetSnapshot: clonePlain(targetCheck.target) },
    result: {},
    idempotencyKey,
    createdAt: now,
    updatedAt: now
  };
  state.adminApprovalRequests ||= [];
  state.adminApprovalRequests.unshift(approvalRequest);
  logOperation(state, actor, "approval.request", "approval", approvalRequest.id, {
    action,
    targetType,
    targetId,
    reason
  });
  saveState();
  return { ok: true, approvalRequest };
}

function approveRefundOrder(state, refundId, actor = {}, reason = "") {
  const refund = refundRepository.findById(state, refundId);
  const result = refund?.refundCashAmount > 0 && !mockOperationsEnabled()
    ? refundService.prepareRefundApproval(state, refundId)
    : approveRefund(state, refundId);
  if (result.ok) {
    logOperation(state, actor, "refund.approve", "refund", refundId, {
      orderId: result.refundOrder?.orderId,
      refundCashAmount: result.refundOrder?.refundCashAmount || 0,
      refundPointAmount: result.refundOrder?.refundPointAmount || 0,
      idempotent: Boolean(result.idempotent),
      reason: cleanReason(reason)
    });
    saveState();
  }
  return result;
}

function approveApprovalRequest(state, approvalId, actor = {}, reason = "") {
  const approvalRequest = findApprovalRequest(state, approvalId);
  if (!approvalRequest) return { ok: false, status: 404, error: "operation failed" };
  if (approvalRequest.status !== "pending") return { ok: false, status: 400, error: "operation failed" };
  const reviewerRoleId = actor.role?.id || actor.id || "unknown";
  if (reviewerRoleId === approvalRequest.requestedByRoleId && !hasWildcardPermission(actor)) {
    return { ok: false, status: 400, error: "operation failed" };
  }

  const result = executeApprovalRequest(state, approvalRequest, actor, reason || approvalRequest.requestReason);
  approvalRequest.reviewedByRoleId = reviewerRoleId;
  approvalRequest.reviewReason = cleanReason(reason);
  approvalRequest.updatedAt = new Date().toISOString();
  approvalRequest.result = result.ok ? serializeApprovalResult(result) : { error: result.error };
  approvalRequest.status = result.ok ? "executed" : "failed";
  logOperation(state, actor, result.ok ? "approval.execute" : "approval.failed", "approval", approvalRequest.id, {
    action: approvalRequest.action,
    targetType: approvalRequest.targetType,
    targetId: approvalRequest.targetId,
    resultStatus: approvalRequest.status,
    reason: cleanReason(reason)
  });
  saveState();
  return result.ok ? { ok: true, approvalRequest, result } : { ...result, approvalRequest };
}

function rejectApprovalRequest(state, approvalId, actor = {}, reason = "") {
  const approvalRequest = findApprovalRequest(state, approvalId);
  if (!approvalRequest) return { ok: false, status: 404, error: "operation failed" };
  if (approvalRequest.status !== "pending") return { ok: false, status: 400, error: "operation failed" };
  approvalRequest.status = "rejected";
  approvalRequest.reviewedByRoleId = actor.role?.id || actor.id || "unknown";
  approvalRequest.reviewReason = cleanReason(reason);
  approvalRequest.updatedAt = new Date().toISOString();
  logOperation(state, actor, "approval.reject", "approval", approvalRequest.id, {
    action: approvalRequest.action,
    targetType: approvalRequest.targetType,
    targetId: approvalRequest.targetId,
    reason: cleanReason(reason)
  });
  saveState();
  return { ok: true, approvalRequest };
}

function verifyPickupOrder(state, orderId, pickupCode, actor = {}, reason = "") {
  const result = verifyPickup(state, orderId, pickupCode, { operatorType: "admin", operatorId: actor.id || actor.role?.id });
  if (result.ok) {
    logOperation(state, actor, "order.pickup_verify", "order", orderId, {
      pickupCodeVerified: true,
      idempotent: Boolean(result.idempotent),
      reason: cleanReason(reason)
    });
    saveState();
  }
  return result;
}

function shipDeliveryOrder(state, orderId, staffId, actor = {}, reason = "") {
  const result = shipOrder(state, orderId, staffId);
  if (result.ok) {
    logOperation(state, actor, "order.ship", "order", orderId, {
      staffId: staffId || null,
      staffName: result.order?.deliveryStaffSnapshot?.name || "",
      idempotent: Boolean(result.idempotent),
      reason: cleanReason(reason)
    });
    saveState();
  }
  return result;
}

function completeDeliveryOrder(state, orderId, actor = {}, reason = "") {
  const result = deliverOrder(state, orderId);
  if (result.ok) {
    logOperation(state, actor, "order.deliver", "order", orderId, {
      deliveredAt: result.order?.deliveredAt || "",
      idempotent: Boolean(result.idempotent),
      reason: cleanReason(reason)
    });
    saveState();
  }
  return result;
}

function scanDeliveryExceptions(state, input = {}, actor = {}) {
  const timeoutMinutes = Math.max(1, Number(input.timeoutMinutes || state.config?.deliveryTimeoutMinutes || 180));
  const now = new Date(input.now || Date.now());
  const cutoff = now.getTime() - timeoutMinutes * 60 * 1000;
  const exceptions = [];

  for (const order of state.orders || []) {
    if (order.fulfillmentType !== "delivery" || order.fulfillmentStatus !== "shipping" || order.status !== "paid") continue;
    const shippedAt = new Date(order.shippedAt || order.createdAt || now).getTime();
    if (!Number.isFinite(shippedAt) || shippedAt > cutoff) continue;
    const exception = createDeliveryException(state, order, "delivery_timeout", "delivery timeout pending dispatch follow-up", {
      timeoutMinutes,
      shippedAt: order.shippedAt || order.createdAt || "",
      deliveryStaffId: order.deliveryStaffId || "",
      deliveryAddress: order.deliveryAddress || ""
    });
    if (exception) exceptions.push(exception);
  }

  logOperation(state, actor, "delivery.scan_exceptions", "delivery", "timeout_batch", {
    timeoutMinutes,
    exceptionCount: exceptions.length,
    orderIds: exceptions.map((item) => item.payload?.orderId).filter(Boolean),
    reason: cleanReason(input.reason)
  });
  saveState();
  return { ok: true, timeoutMinutes, exceptions };
}

function createExceptionRecord(state, input) {
  return createException(state, input);
}

function resolveExceptionRecord(state, exceptionId, action, actor = {}, reason = "") {
  const result = resolveException(state, exceptionId, action);
  if (result.ok) {
    logOperation(state, actor, "exception.resolve", "exception", exceptionId, {
      action,
      bizNo: result.exception?.bizNo || "",
      exceptionType: result.exception?.type || "",
      reason: cleanReason(reason)
    });
    saveState();
  }
  return result;
}

function logPaymentTimeoutCancellation(state, actor = {}, result = {}, reason = "") {
  logOperation(state, actor, "payment.cancel_timeouts", "payment", "timeout_batch", {
    timeoutMinutes: result.timeoutMinutes,
    cancelledCount: result.cancelled?.length || 0,
    paymentIds: (result.cancelled || []).map((item) => item.id),
    reason: cleanReason(reason)
  });
  saveState();
}

function findApprovalRequest(state, approvalId) {
  return (state.adminApprovalRequests || []).find((item) => item.id === approvalId);
}

function isSupportedApprovalAction(action, targetType) {
  return (
    (action === "refund.approve" && targetType === "refund") ||
    (["withdrawal.approve", "withdrawal.reject"].includes(action) && targetType === "withdrawal") ||
    (action === "points.adjust" && targetType === "user") ||
    (action === "monthly_reward.reverse" && targetType === "monthly_reward")
  );
}

function assertApprovalTarget(state, action, targetId, input = {}) {
  if (action === "refund.approve") {
    const target = refundRepository.findById(state, targetId);
    if (!target) return { ok: false, status: 404, error: "operation failed" };
    if (target.status !== "pending_review") return { ok: false, status: 400, error: "operation failed" };
    return { ok: true, target };
  }
  if (action === "points.adjust") {
    const target = userRepository.findById(state, targetId);
    if (!target) return { ok: false, status: 404, error: "operation failed" };
    const checked = validatePointAdjustment(target.points, input.payload?.pointsDelta ?? input.pointsDelta);
    if (!checked.ok) return checked;
    const { pointsDelta } = checked;
    return { ok: true, target, payload: { pointsDelta } };
  }
  if (action === "monthly_reward.reverse") {
    const target = (state.monthlyPointRewardSettlements || []).find((item) => item.id === targetId);
    if (!target) return { ok: false, status: 404, error: "operation failed" };
    if (target.reversedAt) return { ok: false, status: 400, error: "operation failed" };
    const user = userRepository.findById(state, target.userId);
    if (!user) return { ok: false, status: 404, error: "operation failed" };
    if (Number(user.points || 0) < Number(target.rewardPoints || 0)) return { ok: false, status: 409, error: "operation failed" };
    return { ok: true, target, payload: { settlementId: target.id, userId: target.userId } };
  }
  if (["withdrawal.approve", "withdrawal.reject"].includes(action)) {
    const target = state.withdrawRequests.find((item) => item.id === targetId);
    if (!target) return { ok: false, status: 404, error: "operation failed" };
    if (target.status !== "pending_review") return { ok: false, status: 400, error: "operation failed" };
    return { ok: true, target };
  }
  return { ok: false, status: 400, error: "operation failed" };
}

function executeApprovalRequest(state, approvalRequest, actor, reason) {
  if (approvalRequest.action === "refund.approve") {
    return approveRefundOrder(state, approvalRequest.targetId, actor, reason);
  }
  if (approvalRequest.action === "withdrawal.approve") {
    return approveWithdrawal(state, approvalRequest.targetId, actor, reason);
  }
  if (approvalRequest.action === "withdrawal.reject") {
    return rejectWithdrawal(state, approvalRequest.targetId, reason, actor);
  }
  if (approvalRequest.action === "points.adjust") {
    return adjustUserPoints(state, approvalRequest.targetId, approvalRequest.payload, actor, reason, approvalRequest.id);
  }
  if (approvalRequest.action === "monthly_reward.reverse") {
    return reverseMonthlyPointRewardSettlement(state, approvalRequest.targetId, {
      reason,
      actor
    });
  }
  return { ok: false, status: 400, error: "operation failed" };
}

function adjustUserPoints(state, userId, input = {}, actor = {}, reason = "", approvalId = "") {
  const user = userRepository.findById(state, userId);
  if (!user) return { ok: false, status: 404, error: "operation failed" };
  const checked = validatePointAdjustment(user.points, input.pointsDelta);
  if (!checked.ok) return checked;
  const { pointsDelta, afterPoints } = checked;
  const beforePoints = user.points;

  const idempotencyKey = `approval:${approvalId || "manual"}:points_adjust`;
  const existing = state.pointLedger.find((entry) => entry.idempotencyKey === idempotencyKey);
  if (existing) return { ok: true, user, idempotent: true };

  user.points = afterPoints;
  ledgerRepository.addPointEntry(state, {
    id: nextId("pt"),
    userId: user.id,
    changeType: "manual_adjust",
    direction: pointsDelta > 0 ? "in" : "out",
    points: Math.abs(pointsDelta),
    balanceAfter: user.points,
    bizNo: approvalId || `manual:${user.id}`,
    idempotencyKey,
    createdAt: new Date().toISOString()
  });
  logOperation(state, actor, "points.adjust", "user", user.id, {
    beforePoints,
    afterPoints,
    pointsDelta,
    approvalId,
    reason: cleanReason(reason || input.reason)
  });
  saveState();
  return { ok: true, user };
}

function validatePointAdjustment(balance, rawDelta) {
  const numeric = typeof rawDelta === "number" || typeof rawDelta === "string" && /^[+-]?\d+$/.test(rawDelta.trim());
  const pointsDelta = numeric ? Number(rawDelta) : NaN;
  if (!Number.isSafeInteger(pointsDelta) || pointsDelta === 0) return { ok: false, status: 400, error: "积分调整值必须是非零安全整数" };
  if (!Number.isSafeInteger(balance) || balance < 0) return { ok: false, status: 409, error: "当前积分余额异常，请先核对账务" };
  const afterPoints = balance + pointsDelta;
  if (!Number.isSafeInteger(afterPoints) || afterPoints < 0) return { ok: false, status: 409, error: "积分调整后余额不足或超出安全范围" };
  return { ok: true, pointsDelta, afterPoints };
}

function serializeApprovalResult(result) {
  return {
    refundOrder: result.refundOrder ? { id: result.refundOrder.id, status: result.refundOrder.status } : undefined,
    withdrawal: result.withdrawal ? { id: result.withdrawal.id, status: result.withdrawal.status } : undefined,
    user: result.user ? { id: result.user.id, points: result.user.points, status: result.user.status } : undefined,
    idempotent: Boolean(result.idempotent)
  };
}

function hasWildcardPermission(actor) {
  return Boolean(actor.role?.permissions?.includes("*") || actor.permissions?.includes("*"));
}

function logOperation(state, actor, action, targetType, targetId, payload = {}) {
  const reason = cleanReason(payload.reason || payload.remarks || payload.after?.reason);
  const after = payload.after ? { ...payload.after, reason } : { ...payload, reason };
  state.adminOperationLogs.unshift({
    id: nextId("op"),
    adminId: actor.adminId || null,
    roleId: actor.role?.id || actor.id || "unknown",
    action,
    targetType,
    targetId,
    reason,
    detail: payload,
    idempotencyKey: payload.idempotencyKey || payload.after?.idempotencyKey || "",
    before: payload.before || {},
    after,
    createdAt: new Date().toISOString()
  });
}

function cleanReason(reason) {
  return typeof reason === "string" ? reason.trim() : "";
}

function getMonthlyPointRewardOverview(state, options = {}) {
  return buildMonthlyPointRewardOverview(state, options);
}

function settleMonthlyPointRewardBatch(state, options = {}, actor = {}) {
  return settleMonthlyPointRewards(state, { ...options, actor });
}

function reverseMonthlyPointRewardSettlement(state, settlementId, options = {}, actor = {}) {
  return reverseMonthlyPointReward(state, settlementId, { ...options, actor });
}

function clonePlain(value) {
  return JSON.parse(JSON.stringify(value || {}));
}

function roundMoney(value) {
  return Math.round(Number(value || 0) * 100) / 100;
}

module.exports = {
  logOperation,
  getAdminIdentity,
  requirePermission,
  getSummary,
  getLedger,
  listRoles,
  listPermissionCatalog,
  updateRole,
  createRole,
  listAdminUsers,
  createAdminUser,
  updateAdminUser,
  resetAdminPassword,
  deleteAdminUser,
  listDashboardViews,
  listExceptions,
  listRefunds,
  listWithdrawals,
  listUsers,
  listOrders,
  listAddresses,
  listInviteAudits,
  listInventoryLedger,
  updateUser,
  listTickets,
  updateTicket,
  updateConfig,
  createProduct,
  updateProduct,
  listTaskSubmissions,
  reviewTaskSubmission,
  approveWithdrawal,
  rejectWithdrawal,
  listPickupSites,
  listDeliveryTeams,
  createPickupSite,
  updatePickupSite,
  createDeliveryTeam,
  updateDeliveryTeam,
  listOrderStatusLogs,
  listOperationLogs,
  listApprovalRequests,
  saveDashboardViews,
  requestApproval,
  approveApprovalRequest,
  rejectApprovalRequest,
  approveRefundOrder,
  verifyPickupOrder,
  shipDeliveryOrder,
  completeDeliveryOrder,
  scanDeliveryExceptions,
  createExceptionRecord,
  resolveExceptionRecord,
  logPaymentTimeoutCancellation,
  getMonthlyPointRewardOverview,
  settleMonthlyPointRewardBatch,
  reverseMonthlyPointRewardSettlement
};
