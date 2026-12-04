const { getState } = require("../data/store");
const { withPersistence } = require("../data/persistence-scope");
const { resolveUser } = require("../domain/auth");
const { send, readBody, publicUser } = require("../http/http-utils");
const { handleAuthRoutes } = require("./auth-routes");
const { handleCatalogRoutes } = require("./catalog-routes");
const { handleOrderRoutes } = require("./order-routes");
const { handleCommonRoutes } = require("./common-routes");
const { handleTaskRoutes } = require("./task-routes");
const { handleGrowthRoutes } = require("./growth-routes");
const { handleAccountRoutes } = require("./account-routes");
const { handleAdminRoutes } = require("./admin-routes");
const { handleStationRoutes } = require("./station-routes");
const { handlePospalRoutes } = require("./pospal-routes");
const { handleTestRoutes } = require("./test-routes");
const { handlePrintRoutes } = require("./print-routes");
const { handleProductImportRoutes } = require("./product-import-routes");
const { handleWechatOrderRoutes } = require("./wechat-order-routes");
const rateLimit = require("../http/rate-limit");
const checkRateLimit = rateLimit.checkRateLimit || (() => ({ ok: true }));
const paymentTiming = require('../services/payment-timing');

const routeHandlers = [
  handleAuthRoutes,
  handleCatalogRoutes,
  handleWechatOrderRoutes,
  handleOrderRoutes,
  handleCommonRoutes,
  handleTaskRoutes,
  handleGrowthRoutes,
  handleAccountRoutes,
  handlePospalRoutes,
  handleTestRoutes,
  handlePrintRoutes,
  handleAdminRoutes,
  handleProductImportRoutes,
  handleStationRoutes
];

async function routeApi(req, res, url) {
  return paymentTiming.run(req, res, url, async () => {
    let response;
    await withPersistence(() => dispatchApi(req, res, url, (...args) => {
      response = args;
      paymentTiming.recordStatus(args[1]);
      return true;
    }));
    return response ? send(...response) : false;
  });
}

async function dispatchApi(req, res, url, send) {
  const rate = checkRateLimit(req, url);
  if (!rate.ok) return send(res, rate.status, { error: rate.error }, { "Retry-After": String(rate.retryAfter) });
  const state = getState();
  const userAuth = resolveUser(req, state);
  const user = userAuth.ok ? userAuth.user : null;

  if (req.method === "OPTIONS") return send(res, 204, "");
  if (req.method === "GET" && url.pathname === "/api/health") {
    return send(res, 200, { ok: true, service: "tgg-shop-dev" });
  }
  if (requiresUserAuth(req, url) && !userAuth.ok) {
    return send(res, userAuth.status || 401, { error: userAuth.error || "请先登录" });
  }

  const ctx = {
    req,
    res,
    url,
    state,
    user,
    send,
    readBody,
    publicUser
  };

  for (const handler of routeHandlers) {
    if (await handler(ctx)) return true;
  }

  return send(res, 404, { error: "API not found" });
}

function requiresUserAuth(req, url) {
  if (url.pathname === "/api/auth/login") return false;
  if (url.pathname === "/api/auth/wechat-login") return false;
  if (url.pathname === "/api/auth/refresh") return false;
  if (url.pathname === "/api/admin/auth/login") return false;
  if (url.pathname === "/api/admin/auth/refresh") return false;
  if (url.pathname === "/api/station/auth/login") return false;
  if (url.pathname === "/api/station/auth/logout") return false;
  if (url.pathname === "/api/station/auth/refresh") return false;
  if (url.pathname.startsWith("/api/admin/")) return false;
  if (url.pathname.startsWith("/api/station/")) return false;
  if (req.method === "GET" && ["/api/config", "/api/home", "/api/products", "/api/points-exchange", "/api/task-types", "/api/tasks", "/api/task-platform/status", "/api/pickup-sites", "/api/delivery/teams"].includes(url.pathname)) return false;
  if (req.method === "GET" && /^\/api\/products\/[^/]+$/.test(url.pathname)) return false;
  if (req.method === "GET" && /^\/api\/tasks\/[^/]+$/.test(url.pathname)) return false;
  if (req.method === "POST" && url.pathname === "/api/payment-providers/lfwin/notify") return false;
  if (req.method === "POST" && ["/api/payment/lfwin/refund-notify", "/api/payment-providers/lfwin/refund-notify"].includes(url.pathname)) return false;
  if (req.method === "POST" && url.pathname === "/api/task/callback") return false;
  if (req.method === "POST" && url.pathname === "/api/providers/huifu/withdraw-callback") return false;
  if (req.method === "POST" && ["/api/providers/huifu/authorization-callback", "/api/providers/huifu/authorization-revoked-callback"].includes(url.pathname)) return false;
  if (req.method === "POST" && url.pathname === "/api/pospal/callback") return false;
  return true;
}

module.exports = {
  routeApi
};
