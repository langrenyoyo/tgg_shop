const growthService = require("../services/growth-service");
const coinSignin = require("../services/coin-signin-service");
const adDiagnostics = require('../services/signin-ad-diagnostics');
const { ensureInviteIdentity } = require("../services/invite-identity-service");

async function handleGrowthRoutes(ctx) {
  const { req, url, state, user, send } = ctx;

  if (req.method === "GET" && url.pathname === "/api/invite/code") {
    await ensureInviteIdentity(state, user);
    const result = await require("../services/invite-code-service").getInviteCode(user);
    return send(ctx.res, result.status, result.body, { "Cache-Control": "no-store" });
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/invite/info") {
    await ensureInviteIdentity(state, user);
    return send(ctx.res, 200, growthService.getInviteInfo(state, user));
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/invite/list") {
    for (const [name, maximum] of [["page", 1000000], ["count", 100]]) {
      const value = url.searchParams.get(name);
      if (value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 1 || Number(value) > maximum)) return send(ctx.res, 400, { error: `${name} 必须为 1 到 ${maximum} 的整数` });
    }
    return send(ctx.res, 200, growthService.listInviteUsers(state, user, Object.fromEntries(url.searchParams.entries())));
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/invite/stats") {
    return send(ctx.res, 200, growthService.getInviteStats(state, user));
  }

  if (req.method === "GET" && url.pathname === "/api/coin-signin/status") return send(ctx.res, 200, coinSignin.status(state, user));
  if (req.method === 'POST' && url.pathname === '/api/coin-signin/ad-events') {
    const result = await adDiagnostics.accept(user.id, await ctx.readBody(req));
    return send(ctx.res, result.ok ? 200 : result.status, result);
  }
  const coinAction = url.pathname.match(/^\/api\/coin-signin\/(start|round|begin|step|fallback|claim)$/);
  if (req.method === "POST" && coinAction) {
    const input = await ctx.readBody(req);
    const started = Date.now();
    let result;
    try { result = await coinSignin.execute(state, user, coinAction[1], input || {}); }
    catch (error) {
      void adDiagnostics.server(state, user, coinAction[1], input, { status: 500, code: 'INTERNAL_ERROR' }, Date.now() - started);
      throw error;
    }
    void adDiagnostics.server(state, user, coinAction[1], input, result, Date.now() - started);
    return send(ctx.res, result.ok ? 200 : result.status || 400, result.ok ? result : { error: result.error, code: result.code });
  }
  if (req.method === "GET" && url.pathname === "/api/daily-signin/status") return send(ctx.res, 200, growthService.getDailySigninStatus(state, user));
  if (req.method === "POST" && url.pathname === "/api/daily-signin/claim") {
    const result = growthService.claimDailySignin(state, user);
    return send(ctx.res, result.ok ? 200 : result.status || 400, result.ok ? result : { error: result.error });
  }

  // Retire old clients without consuming tickets or changing historical balances.
  if (["/api/signin/status", "/api/signin/start", "/api/signin/ad_complete", "/api/signin/lottery_spin"].includes(url.pathname)) {
    return send(ctx.res, 410, { error: "广告签到功能已下线", code: "AD_FEATURE_REMOVED" });
  }

  return false;
}

module.exports = {
  handleGrowthRoutes
};
