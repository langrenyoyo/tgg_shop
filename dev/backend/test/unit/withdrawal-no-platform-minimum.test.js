process.env.TGG_STORE_MODE = "memory";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createSeed } = require("../../src/data/seed");
const { normalizeState } = require("../../src/data/state-normalizer");
const { activeConfig } = require("../../src/config/active-config");
const { withdrawalNotice } = require("../../src/config/withdrawal-notice");
const { requestWithdrawal } = require("../../src/services/account-service");
const { updateConfig } = require("../../src/services/admin-service");

test("ordinary nonmembers can withdraw sub-yuan balances regardless of legacy platform minimums", () => {
  for (const amount of [0.11, 0.5, 0.99]) {
    const state = createSeed();
    const user = state.users[1];
    user.withdrawableBalance = amount;
    user.memberUntil = null;
    state.config.withdrawMinAmount = 100;
    const request = { amount, idempotencyKey: `small-${amount}` };
    const result = requestWithdrawal(state, user, request);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.withdrawal.amount, amount);
    assert.equal(user.withdrawableBalance, 0);
    const replay = requestWithdrawal(state, user, request);
    assert.equal(replay.idempotent, true);
    assert.equal(replay.withdrawal.id, result.withdrawal.id);
    assert.equal(user.withdrawableBalance, 0);
  }
});

test("channel net minimum and amount precision still reject before freezing funds", () => {
  for (const amount of [0, -1, 0.001, 0.105, 0.09, 0.1, NaN, Infinity]) {
    const state = createSeed();
    const user = state.users[1];
    const balance = user.withdrawableBalance;
    const count = state.withdrawRequests.length;
    const result = requestWithdrawal(state, user, { amount });
    assert.equal(result.ok, false, String(amount));
    assert.equal(user.withdrawableBalance, balance);
    assert.equal(state.withdrawRequests.length, count);
  }
  const state = createSeed();
  state.config.withdrawFeeRate = 0.1;
  assert.equal(requestWithdrawal(state, state.users[1], { amount: 0.1 }).ok, false);
  assert.equal(requestWithdrawal(state, state.users[1], { amount: 0.11 }).ok, true);
});

test("historical notices remove platform thresholds but retain operational and channel terms", () => {
  const notice = "最低提现金额 1 元，单笔提现 1-200 元，每日 2 次。\n1元起提。全天可提交。\n渠道要求扣除手续费后到账金额至少为 0.1 元。";
  const cleaned = withdrawalNotice(notice);
  assert.doesNotMatch(cleaned, /最低提现|1元起提|1-200/);
  assert.match(cleaned, /提现金额须符合支付渠道要求/);
  assert.doesNotMatch(cleaned, /单笔提现上限/);
  assert.doesNotMatch(cleaned, /每日 2 次/);
  assert.match(cleaned, /全天可提交/);
  assert.match(cleaned, /渠道要求扣除手续费后到账金额至少为 0.1 元/);
  assert.equal(withdrawalNotice(cleaned), cleaned);
  const state = createSeed();
  state.config.withdrawMinAmount = 100;
  state.config.withdrawNotice = notice;
  const publicConfig = activeConfig(state.config);
  assert.equal(publicConfig.withdrawMinAmount, undefined);
  assert.equal(publicConfig.withdrawNotice, cleaned);
  const normalized = normalizeState(state);
  assert.equal(normalized.config.withdrawMinAmount, undefined);
  assert.equal(normalized.config.withdrawNotice, cleaned);
  assert.equal(normalized.config.withdrawDailyCountLimit, 0);
  assert.equal(normalized.config.withdrawDailyAmountLimit, 0);
  assert.equal(normalized.config.withdrawFeeRate, 0.1);
});

test("admin saves cleaned notices and cannot reinstate the retired minimum", () => {
  const state = createSeed();
  const actor = { role: { id: "super_admin", permissions: ["*"] } };
  const notice = "提现最低 1 元。手续费为 1%。失败退回余额。";
  const result = updateConfig(state, { withdrawNotice: notice, reason: "取消最低金额" }, actor);
  assert.equal(result.withdrawNotice, "平台提现手续费为 10%。失败退回余额。");
  const before = JSON.stringify(state.config);
  assert.equal(updateConfig(state, { withdrawMinAmount: 1, reason: "旧客户端" }, actor).ok, false);
  assert.equal(JSON.stringify(state.config), before);
  assert.equal(updateConfig(state, { withdrawMinAmount: 0, reason: "取消" }, actor).withdrawMinAmount, undefined);
});

test("the screenshot's custom amount-range wording loses its minimum on public reads, reload and admin saves", () => {
  const actor = { role: { id: "super_admin", permissions: ["*"] } };
  for (const range of ["单笔提现金额为 1 至 500 元", "单笔提现金额为1至500元", "单笔提现金额：1元到500元", "单笔提现 1-500 元"]) {
    const state = createSeed();
    const suffix = "，每人每日最多 2 次，每日 00:00 重置。\n提现手续费为 1%。";
    state.config.withdrawNotice = range + suffix;
    const expected = "提现金额须符合支付渠道要求。\n平台提现手续费为 10%。";
    assert.equal(activeConfig(state.config).withdrawNotice, expected);
    assert.equal(normalizeState(state).config.withdrawNotice, expected);
    assert.equal(updateConfig(state, { withdrawNotice: range + suffix, reason: "清理截图中的旧说明" }, actor).withdrawNotice, expected);
  }
});

test("retired platform maximum cannot restrict withdrawals or be reinstated; channel cap remains authoritative", async t => {
  const huifu = require("../../src/services/withdrawal-provider/huifu-bafang");
  const { handleCatalogRoutes } = require("../../src/routes/catalog-routes");
  t.mock.method(huifu, "maxTransferAmount", () => 500);
  const state = createSeed(), user = state.users[1];
  state.config.withdrawMaxAmount = 1;
  user.withdrawableBalance = 1000;
  assert.equal(requestWithdrawal(state, user, { amount: 500, idempotencyKey: "channel-cap" }).ok, true);
  const before = JSON.stringify(state);
  assert.match(requestWithdrawal(state, user, { amount: 500.01 }).error, /支付渠道单笔最多支持 500/);
  assert.equal(JSON.stringify(state), before);
  let config;
  await handleCatalogRoutes({ req: { method: "GET" }, url: new URL("https://example.test/api/config"), state, send: (_, status, body) => { assert.equal(status, 200); config = body; } });
  assert.equal(config.withdrawChannelMaxAmount, 500);
  assert.equal(config.withdrawMaxAmount, 500); // Released clients still receive the true channel constraint.
  normalizeState(state);
  assert.equal(state.config.withdrawMaxAmount, undefined);
  assert.equal(activeConfig(state.config).withdrawMaxAmount, undefined);
  const actor = { role: { id: "super_admin", permissions: ["*"] } };
  assert.equal(updateConfig(state, { withdrawMaxAmount: 500, reason: "legacy setting" }, actor).ok, false);
  assert.equal(updateConfig(state, { withdrawMaxAmount: 0, reason: "retire setting" }, actor).withdrawMaxAmount, undefined);
  t.mock.method(huifu, "maxTransferAmount", () => 200);
  assert.match(requestWithdrawal(state, user, { amount: 200.01 }).error, /支付渠道单笔最多支持 200/);
});

test("old fee and daily policies are migrated without changing any existing withdrawal snapshots", () => {
  assert.equal(withdrawalNotice("实际到账金额以提交页面展示为准。"), "提交页面展示预计到账金额，实际金额以到账记录为准。");
  const state = createSeed();
  Object.assign(state.config, { withdrawFeeRate: 0.01, withdrawDailyCountLimit: 2, withdrawDailyAmountLimit: 500,
    withdrawNotice: "单笔提现金额为 1 至 500 元，每人每日最多 2 次，每日 00:00 重置。\n全天 24 小时均可提交，正常情况下申请受理后 10 分钟内到账至已绑定的微信零钱。\n提现手续费为 1%，提现失败后金额退回余额。" });
  const user = state.users[1];
  user.withdrawableBalance = 20;
  const first = requestWithdrawal(state, user, { amount: 10, idempotencyKey: "old-request" });
  assert.equal(first.ok, true);
  first.withdrawal.fee = 0.1;
  first.withdrawal.arrivalAmount = 9.9;
  const oldSnapshot = JSON.stringify(state.withdrawRequests);
  normalizeState(state);
  assert.equal(JSON.stringify(state.withdrawRequests), oldSnapshot);
  const replay = requestWithdrawal(state, user, { amount: 10, idempotencyKey: "old-request" });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.withdrawal.fee, 0.1);
  assert.equal(replay.withdrawal.arrivalAmount, 9.9);
  assert.equal(user.withdrawableBalance, 10);
  const next = requestWithdrawal(state, user, { amount: 10, idempotencyKey: "new-request" });
  assert.equal(next.withdrawal.fee, 1);
  assert.equal(next.withdrawal.arrivalAmount, 9);
  const config = activeConfig(state.config);
  assert.equal(config.withdrawFeeRate, 0.1);
  assert.equal(config.withdrawDailyCountLimit, 0);
  assert.equal(config.withdrawDailyAmountLimit, 0);
  assert.doesNotMatch(config.withdrawNotice, /1%|2 次|00:00|10\s*分钟|1 至/);
  assert.match(config.withdrawNotice, /提交申请后预计 1 个工作日内到账/);
  assert.match(config.withdrawNotice, /提现失败后金额退回余额/);
  const actor = { role: { id: "super_admin", permissions: ["*"] } };
  for (const key of ["withdrawFeeRate", "withdrawDailyCountLimit", "withdrawDailyAmountLimit"]) {
    assert.equal(updateConfig(state, { [key]: 1, reason: "legacy client" }, actor).ok, false);
    assert.equal(state.config[key], key === "withdrawFeeRate" ? 0.1 : 0);
  }
});

test("10 percent withdrawal fees round in cents and conserve the full amount", () => {
  for (const [amount, fee, arrival] of [[0.11, 0.01, 0.1], [0.14, 0.01, 0.13], [0.15, 0.02, 0.13], [0.5, 0.05, 0.45], [0.99, 0.1, 0.89], [10, 1, 9], [123.45, 12.35, 111.1], [200, 20, 180]]) {
    const state = createSeed(), user = state.users[1];
    user.withdrawableBalance = 500;
    state.config.withdrawFeeRate = 0; // Old stored values cannot disable the policy.
    const result = requestWithdrawal(state, user, { amount, idempotencyKey: "round-fee" });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.withdrawal.fee, fee); assert.equal(result.withdrawal.arrivalAmount, arrival);
    assert.equal(Math.round((fee + arrival) * 100), Math.round(amount * 100));
    assert.equal(user.withdrawableBalance, Math.round((500 - amount) * 100) / 100);
    assert.equal(requestWithdrawal(state, user, { amount, idempotencyKey: "round-fee" }).idempotent, true);
    assert.equal(state.withdrawableLedger.filter(row => row.bizNo === result.withdrawal.id).length, 1);
  }
});

test("historical zero-fee requests retain zero fees after migration and idempotent replay", () => {
  const state = createSeed(), user = state.users[1];
  const payload = { amount: 10, idempotencyKey: "historical-free" };
  const old = requestWithdrawal(state, user, payload).withdrawal;
  old.fee = 0; old.arrivalAmount = 10;
  const before = JSON.stringify(state.withdrawRequests), balance = user.withdrawableBalance;
  normalizeState(state);
  assert.equal(JSON.stringify(state.withdrawRequests), before);
  const replay = requestWithdrawal(state, user, payload);
  assert.equal(replay.idempotent, true); assert.equal(replay.withdrawal.fee, 0); assert.equal(replay.withdrawal.arrivalAmount, 10);
  assert.equal(user.withdrawableBalance, balance);
});
