const adminService = require("../services/admin-service");
const paymentService = require("../services/payment-service");
const withdrawalService = require("../services/withdrawal-service");
const refundReturns = require("../services/refund-return-service");
const taskReconciliation = require("../services/task-reconciliation-service");
const accountService = require("../services/account-service");
const refundService = require("../services/refund-service");

async function handleAdminRoutes(ctx) {
  const { req, url, state, send } = ctx;
  if (!url.pathname.startsWith("/api/admin/")) return false;
  if (url.pathname === '/api/admin/payment-timings') {
    const check = adminService.requirePermission(req, state, 'ledger:read');
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    if (req.method !== 'GET') return send(ctx.res, 405, { error: '不支持的操作' });
    const result = await require('../services/payment-timing').query(Object.fromEntries(url.searchParams));
    return send(ctx.res, 200, result, { 'Cache-Control': 'no-store' });
  }
  if (url.pathname === '/api/admin/coin-signin/ad-events') {
    const check = adminService.requirePermission(req, state, 'config:read');
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    if (req.method !== 'GET') return send(ctx.res, 405, { error: '不支持的操作' });
    const result = await require('../services/signin-ad-diagnostics').query(Object.fromEntries(url.searchParams));
    return send(ctx.res, 200, result, { 'Cache-Control': 'no-store' });
  }
  const stationAccountMatch = url.pathname.match(/^\/api\/admin\/station-accounts(?:\/([^/]+)(?:\/(reset-password|unbind-wechat))?)?$/);
  if (stationAccountMatch) {
    const check = adminService.requirePermission(req, state, "admin:manage");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    const service = require("../services/station-account-service");
    const [, id, operation] = stationAccountMatch;
    if (req.method === "GET" && !id) return send(ctx.res, 200, service.list(state));
    const action = req.method === "POST" && !id ? "create" : req.method === "PATCH" && id && !operation ? "update" : req.method === "POST" && operation ? operation : null;
    if (!action) return send(ctx.res, 405, { error: "不支持的操作" });
    const result = await service.mutate(state, id, action, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? action === "create" ? 201 : 200 : result.status, result.ok ? result.account : { error: result.error });
  }
  const taskReconcileMatch = url.pathname.match(/^\/api\/admin\/task-submissions\/([^/]+)\/reconcile$/);
  if (req.method === "POST" && taskReconcileMatch) {
    const check = adminService.requirePermission(req, state, "task:review");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    const result = await taskReconciliation.reconcile(state, taskReconcileMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.submission : { error: result.error });
  }

  const returnMatch = url.pathname.match(/^\/api\/admin\/refund-returns(?:\/([^/]+)\/resolve)?$/);
  if (returnMatch) {
    const check = adminService.requirePermission(req, state, "stock:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    if (req.method === "GET" && !returnMatch[1]) return send(ctx.res, 200, refundReturns.listReturns(state));
    if (req.method === "POST" && returnMatch[1]) {
      const result = await refundReturns.resolveReturn(state, returnMatch[1], await ctx.readBody(req), check);
      return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.ticket : { error: result.error });
    }
  }

  if (req.method === "GET" && url.pathname === "/api/admin/auth/me") {
    const identity = adminService.getAdminIdentity(req, state);
    return identity ? send(ctx.res, 200, identity) : send(ctx.res, 401, { error: "请先登录后台" });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/search") {
    const identity = adminService.getAdminIdentity(req, state);
    if (!identity) return send(ctx.res, 401, { error: "请先登录后台" });
    const result = require("../services/admin-search-service").searchAdmin(state, url.searchParams.get("q"), identity.permissions);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result : { error: result.error });
  }

  const permissionByPath = {
    "/api/admin/summary": "order:read",
    "/api/admin/dashboard-views": "order:read",
    "/api/admin/orders": "order:read",
    "/api/admin/products": "product:read",
    "/api/admin/products/export.xls": "product:read",
    "/api/admin/inventory-ledger": "stock:write",
    "/api/admin/ledger": "ledger:read",
    "/api/admin/permissions": "role:read",
    "/api/admin/exceptions": "exception:read",
    "/api/admin/refunds": "refund:approve",
    "/api/admin/withdrawals": "withdraw:approve",
    "/api/admin/config": "config:read",
    "/api/admin/monthly-point-rewards": "config:read",
    "/api/admin/pickup-sites": "pickup_site:write",
    "/api/admin/delivery-teams": "delivery:dispatch",
    "/api/admin/order-status-logs": "order:read",
    "/api/admin/operation-logs": "role:read",
    "/api/admin/approval-requests": "approval:request",
    "/api/admin/task-submissions": "task:review",
    "/api/admin/ranking": "ranking:read",
    "/api/admin/users": "customer:read",
    "/api/admin/addresses": "customer:read",
    "/api/admin/invites": "customer:read",
    "/api/admin/tickets": "ticket:write"
  };

  const requiredPermission = permissionByPath[url.pathname];
  if (requiredPermission) {
    const check = adminService.requirePermission(req, state, requiredPermission);
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/summary") {
    return send(ctx.res, 200, adminService.getSummary(state, Object.fromEntries(url.searchParams.entries())));
  }

  if (req.method === "GET" && url.pathname === "/api/admin/ranking") {
    return send(ctx.res, 200, accountService.getRanking(state, null));
  }

  if (req.method === "GET" && url.pathname === "/api/admin/dashboard-views") {
    const check = adminService.requirePermission(req, state, "order:read");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    return send(ctx.res, 200, adminService.listDashboardViews(state, check));
  }

  if (req.method === "PUT" && url.pathname === "/api/admin/dashboard-views") {
    const check = adminService.requirePermission(req, state, "order:read");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.saveDashboardViews(state, await ctx.readBody(req), check);
    return send(ctx.res, 200, result);
  }

  if (req.method === "GET" && url.pathname === "/api/admin/orders") {
    const check = adminService.requirePermission(req, state, "order:read");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const canVerifyPickup = check.role.permissions.includes("*") || check.role.permissions.includes("order:fulfillment");
    return send(ctx.res, 200, adminService.listOrders(state, { includePickupCode: canVerifyPickup }));
  }

  const pickupVerifyMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/pickup-verify$/);
  if (req.method === "POST" && pickupVerifyMatch) {
    const check = adminService.requirePermission(req, state, "order:fulfillment");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.verifyPickupOrder(state, pickupVerifyMatch[1], body.pickupCode, check, body.reason);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.order : { error: result.error });
  }

  const shipMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/ship$/);
  if (req.method === "POST" && shipMatch) {
    const check = adminService.requirePermission(req, state, "order:fulfillment");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.shipDeliveryOrder(state, shipMatch[1], body.staffId, check, body.reason);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.order : { error: result.error });
  }

  const deliverMatch = url.pathname.match(/^\/api\/admin\/orders\/([^/]+)\/deliver$/);
  if (req.method === "POST" && deliverMatch) {
    const check = adminService.requirePermission(req, state, "order:fulfillment");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.completeDeliveryOrder(state, deliverMatch[1], check, body.reason);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.order : { error: result.error });
  }

  if (req.method === "POST" && url.pathname === "/api/admin/delivery/scan-exceptions") {
    const check = adminService.requirePermission(req, state, "delivery:dispatch");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.scanDeliveryExceptions(state, await ctx.readBody(req), check);
    return send(ctx.res, 200, result);
  }

  if (req.method === "GET" && url.pathname === "/api/admin/products/export.xls") {
    return send(ctx.res, 200, require("../services/product-export-service").exportProducts(state), {
      "Content-Type": "application/vnd.ms-excel",
      "Content-Disposition": "attachment; filename=products.xls; filename*=UTF-8''" + encodeURIComponent("商品数据.xls"),
      "Cache-Control": "no-store"
    });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/products") return send(ctx.res, 200,
    require("../repositories/product-repository").listVisible(state).map(product => ({ ...product,
      importDetails: state.config.productImports?.metadata?.[product.id] || null })));
  if (url.pathname === "/api/admin/product-categories" && ["GET", "DELETE"].includes(req.method)) {
    const check = adminService.requirePermission(req, state, req.method === "GET" ? "product:read" : "product:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    const service = require("../services/product-catalog-admin");
    if (req.method === "GET") return send(ctx.res, 200, service.listCategories(state));
    const body = await ctx.readBody(req);
    const result = service.deleteCategory(state, body.name, check, adminService.logOperation);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.categories : { error: result.error });
  }
  const catalogMutationMatch = url.pathname.match(/^\/api\/admin\/products\/([^/]+)(\/position)?$/);
  if (catalogMutationMatch && ((req.method === "DELETE" && !catalogMutationMatch[2]) || (req.method === "PATCH" && catalogMutationMatch[2]))) {
    const check = adminService.requirePermission(req, state, "product:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    const service = require("../services/product-catalog-admin");
    const method = req.method === "DELETE" ? "deleteProduct" : "moveProduct";
    const result = service[method](state, decodeURIComponent(catalogMutationMatch[1]), await ctx.readBody(req), check, adminService.logOperation);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/inventory-ledger") return send(ctx.res, 200, adminService.listInventoryLedger(state));
  if (req.method === "POST" && url.pathname === "/api/admin/products") {
    const check = adminService.requirePermission(req, state, "product:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.createProduct(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 201 : result.status, result.ok ? result.product : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/config") return send(ctx.res, 200, { ...require("../config/active-config").activeConfig(state.config), coinSignin: require("../services/coin-signin-config").config(state), coinSigninVerificationReady: require("../services/signin-ad-verifier").configured(), coinSigninVerificationMode: require("../services/signin-ad-verifier").nativeMode() ? 'wechat_client' : 'external' });
  if (req.method === "GET" && url.pathname === "/api/admin/monthly-point-rewards") {
    const check = adminService.requirePermission(req, state, "config:read");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    return send(ctx.res, 200, adminService.getMonthlyPointRewardOverview(state, Object.fromEntries(url.searchParams.entries())));
  }
  if (req.method === "PATCH" && url.pathname === "/api/admin/config") {
    const check = adminService.requirePermission(req, state, "config:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updateConfig(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok === false ? result.status || 400 : 200, result);
  }
  if (req.method === "POST" && url.pathname === "/api/admin/monthly-point-rewards/settle") {
    const check = adminService.requirePermission(req, state, "config:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    return send(ctx.res, 200, adminService.settleMonthlyPointRewardBatch(state, body, check));
  }

  const monthlyRewardReverseMatch = url.pathname.match(/^\/api\/admin\/monthly-point-rewards\/([^/]+)\/reverse$/);
  if (req.method === "POST" && monthlyRewardReverseMatch) {
    const check = adminService.requirePermission(req, state, "config:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.reverseMonthlyPointRewardSettlement(state, monthlyRewardReverseMatch[1], body, check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result : { error: result.error });
  }

  const productMatch = url.pathname.match(/^\/api\/admin\/products\/([^/]+)$/);
  if (req.method === "PATCH" && productMatch) {
    const check = adminService.requirePermission(req, state, "product:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updateProduct(state, productMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.product : { error: result.error });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/task-submissions") return send(ctx.res, 200, adminService.listTaskSubmissions(state));

  if (req.method === "GET" && url.pathname === "/api/admin/users") return send(ctx.res, 200, adminService.listUsers(state));
  if (req.method === "GET" && url.pathname === "/api/admin/addresses") return send(ctx.res, 200, adminService.listAddresses(state));
  if (req.method === "GET" && url.pathname === "/api/admin/invites") return send(ctx.res, 200, adminService.listInviteAudits(state));

  const userMatch = url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
  if (req.method === "PATCH" && userMatch) {
    const body = await ctx.readBody(req);
    const membershipAdjustment = body.memberMonths !== undefined && Number(body.memberMonths) !== 0;
    const check = adminService.requirePermission(req, state, membershipAdjustment || body.clearMember === true ? "membership:manage" : "customer:read");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updateUser(state, userMatch[1], body, check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.user : { error: result.error });
  }

  const taskApproveMatch = url.pathname.match(/^\/api\/admin\/task-submissions\/([^/]+)\/approve$/);
  if (req.method === "POST" && taskApproveMatch) {
    const check = adminService.requirePermission(req, state, "task:review");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.reviewTaskSubmission(state, taskApproveMatch[1], "approved", body.remarks || "admin approved", check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.submission : { error: result.error });
  }

  const taskRejectMatch = url.pathname.match(/^\/api\/admin\/task-submissions\/([^/]+)\/reject$/);
  if (req.method === "POST" && taskRejectMatch) {
    const check = adminService.requirePermission(req, state, "task:review");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.reviewTaskSubmission(state, taskRejectMatch[1], "rejected", body.remarks || "admin rejected", check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.submission : { error: result.error });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/pickup-sites") return send(ctx.res, 200, adminService.listPickupSites(state));
  if (req.method === "POST" && url.pathname === "/api/admin/pickup-sites") {
    const check = adminService.requirePermission(req, state, "pickup_site:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.createPickupSite(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 201 : result.status, result.ok ? result.site : { error: result.error });
  }
  const pickupSiteMatch = url.pathname.match(/^\/api\/admin\/pickup-sites\/([^/]+)$/);
  if (req.method === "PATCH" && pickupSiteMatch) {
    const check = adminService.requirePermission(req, state, "pickup_site:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updatePickupSite(state, pickupSiteMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.site : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/delivery-teams") return send(ctx.res, 200, adminService.listDeliveryTeams(state));
  if (req.method === "POST" && url.pathname === "/api/admin/delivery-teams") {
    const check = adminService.requirePermission(req, state, "delivery:dispatch");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.createDeliveryTeam(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 201 : result.status, result.ok ? result.team : { error: result.error });
  }
  const deliveryTeamMatch = url.pathname.match(/^\/api\/admin\/delivery-teams\/([^/]+)$/);
  if (req.method === "PATCH" && deliveryTeamMatch) {
    const check = adminService.requirePermission(req, state, "delivery:dispatch");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updateDeliveryTeam(state, deliveryTeamMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.team : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/tickets") return send(ctx.res, 200, adminService.listTickets(state));
  const ticketMatch = url.pathname.match(/^\/api\/admin\/tickets\/([^/]+)$/);
  if (req.method === "PATCH" && ticketMatch) {
    const check = adminService.requirePermission(req, state, "ticket:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updateTicket(state, ticketMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.ticket : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/order-status-logs") return send(ctx.res, 200, adminService.listOrderStatusLogs(state));
  if (req.method === "GET" && url.pathname === "/api/admin/operation-logs") return send(ctx.res, 200, adminService.listOperationLogs(state));
  if (req.method === "GET" && url.pathname === "/api/admin/approval-requests") return send(ctx.res, 200, adminService.listApprovalRequests(state));
  if (req.method === "POST" && url.pathname === "/api/admin/approval-requests") {
    const check = adminService.requirePermission(req, state, "approval:request");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.requestApproval(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 201 : result.status, result.ok ? result.approvalRequest : { error: result.error });
  }

  const approveApprovalMatch = url.pathname.match(/^\/api\/admin\/approval-requests\/([^/]+)\/approve$/);
  if (req.method === "POST" && approveApprovalMatch) {
    const check = adminService.requirePermission(req, state, "approval:review");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.approveApprovalRequest(state, approveApprovalMatch[1], check, body.reason);
    if (result.ok && result.result?.awaitingProvider && result.approvalRequest?.action === "refund.approve") {
      const submission = await refundService.submitRefund(state, result.approvalRequest.targetId);
      result.result = { ...result.result, providerSubmission: submission };
      result.approvalRequest.result = result.result;
      await require("../data/store").saveState();
      if (!submission.ok) return send(ctx.res, submission.status || 502, { error: submission.error, approvalRequest: result.approvalRequest, result: result.result });
    }
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.approvalRequest : { error: result.error, approvalRequest: result.approvalRequest });
  }

  const rejectApprovalMatch = url.pathname.match(/^\/api\/admin\/approval-requests\/([^/]+)\/reject$/);
  if (req.method === "POST" && rejectApprovalMatch) {
    const check = adminService.requirePermission(req, state, "approval:review");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.rejectApprovalRequest(state, rejectApprovalMatch[1], check, body.reason);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.approvalRequest : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/ledger") {
    return send(ctx.res, 200, adminService.getLedger(state, Object.fromEntries(url.searchParams.entries())));
  }

  if (req.method === "POST" && url.pathname === "/api/admin/payments/cancel-timeouts") {
    const check = adminService.requirePermission(req, state, "exception:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = paymentService.cancelTimedOutPayments(state, body);
    adminService.logPaymentTimeoutCancellation(state, check, result, body.reason);
    return send(ctx.res, 200, result);
  }
  if (req.method === "GET" && url.pathname === "/api/admin/permissions") return send(ctx.res, 200, adminService.listRoles(state));
  if (req.method === "POST" && url.pathname === "/api/admin/roles") {
    const check = adminService.requirePermission(req, state, "role:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    const result = adminService.createRole(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 201 : result.status, result.ok ? result.role : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/admin-users") {
    const check = adminService.requirePermission(req, state, "admin:manage");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    return send(ctx.res, 200, adminService.listAdminUsers(state));
  }
  if (req.method === "POST" && url.pathname === "/api/admin/admin-users") {
    const check = adminService.requirePermission(req, state, "admin:manage");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.createAdminUser(state, await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 201 : result.status, result.ok ? result.admin : { error: result.error });
  }
  const adminUserMatch = url.pathname.match(/^\/api\/admin\/admin-users\/([^/]+)$/);
  if (req.method === "DELETE" && adminUserMatch) {
    const check = adminService.requirePermission(req, state, "admin:manage");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.deleteAdminUser(state, adminUserMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result : { error: result.error });
  }
  if (req.method === "PATCH" && adminUserMatch) {
    const check = adminService.requirePermission(req, state, "admin:manage");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.updateAdminUser(state, adminUserMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.admin : { error: result.error });
  }
  const adminPasswordMatch = url.pathname.match(/^\/api\/admin\/admin-users\/([^/]+)\/reset-password$/);
  if (req.method === "POST" && adminPasswordMatch) {
    const check = adminService.requirePermission(req, state, "admin:manage");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = adminService.resetAdminPassword(state, adminPasswordMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/permissions/catalog") {
    const check = adminService.requirePermission(req, state, "role:read");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    return send(ctx.res, 200, adminService.listPermissionCatalog());
  }
  const roleMatch = url.pathname.match(/^\/api\/admin\/permissions\/([^/]+)$/);
  if (req.method === "PATCH" && roleMatch) {
    const check = adminService.requirePermission(req, state, "role:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error });
    const result = adminService.updateRole(state, roleMatch[1], await ctx.readBody(req), check);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.role : { error: result.error });
  }
  if (req.method === "GET" && url.pathname === "/api/admin/exceptions") return send(ctx.res, 200, adminService.listExceptions(state));
  if (req.method === "POST" && url.pathname === "/api/admin/exceptions") {
    const check = adminService.requirePermission(req, state, "exception:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    return send(ctx.res, 201, adminService.createExceptionRecord(state, body));
  }

  const resolveExceptionMatch = url.pathname.match(/^\/api\/admin\/exceptions\/([^/]+)\/resolve$/);
  if (req.method === "POST" && resolveExceptionMatch) {
    const check = adminService.requirePermission(req, state, "exception:write");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const body = await ctx.readBody(req);
    const result = adminService.resolveExceptionRecord(state, resolveExceptionMatch[1], body.action, check, body.reason);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.exception : { error: result.error });
  }

  if (req.method === "GET" && url.pathname === "/api/admin/refunds") return send(ctx.res, 200, adminService.listRefunds(state));
  if (req.method === "GET" && url.pathname === "/api/admin/withdrawals") return send(ctx.res, 200, adminService.listWithdrawals(state));
  const providerQueryMatch = url.pathname.match(/^\/api\/admin\/withdrawals\/([^/]+)\/query-provider$/);
  if (req.method === "POST" && providerQueryMatch) {
    const check = adminService.requirePermission(req, state, "withdraw:approve");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = await withdrawalService.queryWithdrawal(state, providerQueryMatch[1]);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.withdrawal : { error: result.error });
  }
  const providerSubmitMatch = url.pathname.match(/^\/api\/admin\/withdrawals\/([^/]+)\/submit-provider$/);
  if (req.method === "POST" && providerSubmitMatch) {
    const check = adminService.requirePermission(req, state, "withdraw:approve");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const result = await withdrawalService.submitWithdrawal(state, providerSubmitMatch[1]);
    return send(ctx.res, result.ok ? 200 : result.status, result.ok ? result.withdrawal : { error: result.error, providerStatus: result.providerStatus });
  }

  const approveWithdrawalMatch = url.pathname.match(/^\/api\/admin\/withdrawals\/([^/]+)\/approve$/);
  if (req.method === "POST" && approveWithdrawalMatch) {
    const check = adminService.requirePermission(req, state, "withdraw:approve");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    return send(ctx.res, 409, { error: "提现通过属于敏感财务操作，请先提交二级审批", action: "withdrawal.approve", targetId: approveWithdrawalMatch[1] });
  }

  const rejectWithdrawalMatch = url.pathname.match(/^\/api\/admin\/withdrawals\/([^/]+)\/reject$/);
  if (req.method === "POST" && rejectWithdrawalMatch) {
    const check = adminService.requirePermission(req, state, "withdraw:approve");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    return send(ctx.res, 409, { error: "提现驳回属于敏感财务操作，请先提交二级审批", action: "withdrawal.reject", targetId: rejectWithdrawalMatch[1] });
  }

  const approveRefundMatch = url.pathname.match(/^\/api\/admin\/refunds\/([^/]+)\/approve$/);
  if (req.method === "POST" && approveRefundMatch) {
    const check = adminService.requirePermission(req, state, "refund:approve");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    return send(ctx.res, 409, { error: "退款通过属于敏感财务操作，请先提交二级审批", action: "refund.approve", targetId: approveRefundMatch[1] });
  }
  const refundProviderMatch = url.pathname.match(/^\/api\/admin\/refunds\/([^/]+)\/(submit-provider|query-provider|retry-provider)$/);
  if (req.method === "POST" && refundProviderMatch) {
    const check = adminService.requirePermission(req, state, "refund:approve");
    if (!check.ok) return send(ctx.res, check.status, { error: check.error, role: check.role });
    const refundId = refundProviderMatch[1];
    const action = refundProviderMatch[2];
    const result = action === "query-provider"
      ? await refundService.queryRefund(state, refundId)
      : await refundService.submitRefund(state, refundId, { retry: action === "retry-provider" });
    return send(ctx.res, result.ok ? 200 : result.status || 400, result.ok ? result : { error: result.error, refundOrder: result.refundOrder });
  }

  return false;
}

module.exports = {
  handleAdminRoutes
};
