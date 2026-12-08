process.env.NODE_NO_WARNINGS = "1";

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const APP_PORT = 5200 + Math.floor(Math.random() * 400);
const CDP_PORT = 9300 + Math.floor(Math.random() * 400);
const BASE = `http://127.0.0.1:${APP_PORT}`;

test("user and admin frontends support core click flows", async (t) => {
  const chromePath = findChrome();
  if (!chromePath) {
    t.skip("Chrome executable not found; skipping browser E2E");
    return;
  }

  const server = startServer(true);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-cdp-"));
  const chrome = spawn(chromePath, [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-extensions",
    "--remote-allow-origins=*",
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${userDataDir}`,
    "about:blank"
  ], { stdio: "ignore" });

  try {
    await waitForJson(`${BASE}/api/health`);
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    const setupLogin = await fetch(`${BASE}/api/admin/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: "super_admin", password: "123456" }) }).then(res => res.json());
    const setupConfig = await fetch(`${BASE}/api/admin/config`, { method: "PATCH", headers: { "Content-Type": "application/json", Authorization: `Bearer ${setupLogin.token}` }, body: JSON.stringify({ membershipMonthlyPoints: 100 }) });
    assert.equal(setupConfig.status, 200);

    const userPage = await CDPPage.create(`${BASE}/user?skipSplash=1`);
    await userPage.waitForText("热门推荐");
    await userPage.click('button[data-tab="category"]');
    await userPage.waitForText("商品分类");
    await userPage.click('[data-category-name="纯积分"]');
    await userPage.waitForText("纯积分 · 综合");
    await userPage.waitForText("精品香蕉 2斤");
    await userPage.waitForExpression(`!document.body.innerText.includes("丹东草莓 500g")`);
    await userPage.click('[data-category-name="水果"]');
    await userPage.waitForText("水果 · 综合");
    await userPage.waitForText("丹东草莓 500g");
    await userPage.click('[data-category-mode="cash"]');
    await userPage.waitForText("水果 · 会员现金购");
    await userPage.waitForExpression(`document.querySelector('[data-category-mode="cash"]').classList.contains('active')`);
    await userPage.click('[data-category-name="全部"]');
    await userPage.click('[data-category-mode="pure"]');
    await userPage.waitForText("全部 · 纯积分兑");
    await userPage.waitForText("精品香蕉 2斤");
    await userPage.click('button[data-tab="home"]');
    await userPage.waitForText("热门推荐");
    await userPage.click('[data-page="pointsExchange"]');
    await userPage.waitForText("纯积分兑换专区");
    // Checkout is protected. Keep the guest browsing/cart coverage above, then
    // authenticate explicitly before exercising the order flow.
    await userPage.evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'u_1001', password: '123456' }) })
      .then((res) => res.json())
      .then((data) => {
        if (!data.token) throw new Error(data.error || 'login failed');
        localStorage.setItem('tggUserId', 'u_1001');
        localStorage.setItem('tggUserToken', data.token);
        localStorage.setItem('tggUserRefreshToken', data.refreshToken);
      })`);
    await userPage.goto(`${BASE}/user?skipSplash=1`);
    await userPage.waitForText("热门推荐");
    await userPage.click('[data-page="pointsExchange"]');
    await userPage.waitForText("纯积分兑换专区");
    await userPage.click('[data-cart-product="p_banana"]');
    await userPage.waitForText("已加入购物车");
    await userPage.click('button[data-tab="cart"]');
    await userPage.waitForExpression(`Boolean(document.querySelector('[data-page="checkoutPickup"]'))`);
    await userPage.click('[data-page="checkoutPickup"]');
    await userPage.waitForText("确认订单");
    await userPage.click('[data-checkout-submit="pickup"]');
    await userPage.waitForText("我的订单");
    await userPage.waitForText("核销码");

    await userPage.evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'u_1002', password: '123456' }) })
      .then((res) => res.json())
      .then((data) => {
        localStorage.setItem('tggUserId', 'u_1002');
        localStorage.setItem('tggUserToken', data.token);
        localStorage.setItem('tggUserRefreshToken', data.refreshToken);
      })`);
    await userPage.goto(`${BASE}/user?skipSplash=1`);
    await userPage.waitForText("热门推荐");

    const normalUserBefore = await userPage.evaluate(`fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    assert.equal(normalUserBefore.isMember, false, "u_1002 should start as a normal user");

    await userPage.click('[data-page="pointsExchange"]');
    await userPage.waitForText("纯积分兑换专区");
    await userPage.click('[data-cart-product="p_bokchoy"]');
    await userPage.waitForText("已加入购物车");
    await userPage.click('button[data-tab="cart"]');
    await userPage.waitForExpression(`Boolean(document.querySelector('[data-page="checkoutPickup"]'))`);
    await userPage.click('[data-page="checkoutPickup"]');
    await userPage.waitForText("纯积分兑换订单");
    await userPage.click('[data-checkout-submit="pickup"]');
    await userPage.waitForText("我的订单");
    await userPage.waitForText("有机青菜 1份");

    const normalUserAfterExchange = await userPage.evaluate(`fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    const normalUserOrders = await userPage.evaluate(`fetch('/api/orders', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    const purePointsOrder = normalUserOrders.find((order) =>
      order.paymentMode === "pure_points"
      && order.items.some((item) => item.productId === "p_bokchoy")
    );
    assert.ok(purePointsOrder, "normal user should complete a pure-points order");
    assert.ok(purePointsOrder.pickupCode, "pure-points pickup order should generate a pickup code");
    assert.equal(normalUserAfterExchange.points, normalUserBefore.points - 99, "pure-points order should deduct points");
    assert.equal(normalUserAfterExchange.isMember, false, "pure-points exchange must not silently upgrade membership");

    await userPage.click('button[data-tab="home"]');
    await userPage.waitForText("热门推荐");
    await userPage.click('[data-buy="p_strawberry"]');
    await userPage.waitForText("会员开通");
    await userPage.waitForText("当前为普通用户");
    await userPage.waitForText("买产品送会员");

    await userPage.click('[data-action="member"]');
    await userPage.waitForExpression(`document.querySelector('[data-category-name="买商品送会员"]')?.classList.contains('active')`);
    await userPage.click('button[data-tab="home"]');
    await userPage.click('[data-buy="p_strawberry"]');
    await userPage.waitForText("使用 100 积分开通");
    await userPage.click('[data-action="memberPoints"]');
    await userPage.waitForText("会员剩余");
    await userPage.waitForText("买产品送会员");

    const openedMember = await userPage.evaluate(`fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    const openedMemberPayments = await userPage.evaluate(`fetch('/api/payments', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    assert.equal(openedMember.isMember, true, "member subscription should activate membership");
    assert.ok(openedMember.memberDaysLeft > 0, "activated member should have remaining days");
    assert.ok(
      openedMemberPayments.some((payment) => payment.payScene === "member_open" && payment.status === "paid"),
      "member subscription should create a paid membership ledger"
    );

    const firstMemberUntil = new Date(openedMember.memberUntil).getTime();
    await userPage.click('[data-action="memberPoints"]');
    await userPage.waitForExpression(`fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } })
      .then((res) => res.json())
      .then((user) => new Date(user.memberUntil).getTime() > ${firstMemberUntil})`);

    const renewedMember = await userPage.evaluate(`fetch('/api/me', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    const renewedMemberPayments = await userPage.evaluate(`fetch('/api/payments', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    assert.ok(
      new Date(renewedMember.memberUntil).getTime() - firstMemberUntil >= 27 * 24 * 60 * 60 * 1000,
      "renewal should extend membership by about one month"
    );
    assert.ok(
      renewedMemberPayments.filter((payment) => payment.payScene === "member_open" && payment.status === "paid").length >= 2,
      "opening and renewing membership should create two paid membership ledgers"
    );

    // The fixture store is separate from local membership: wait for the real
    // worker to send the renewal before exercising successful cash checkout.
    await userPage.waitForExpression(`fetch('/api/admin/users', { headers: { Authorization: 'Bearer ' + ${JSON.stringify(setupLogin.token)} } })
      .then(res => res.json()).then(users => users.find(user => user.id === 'u_1002')?.pospalMembershipSync?.status === 'synced')`, 20000);

    await userPage.click('button[data-tab="home"]');
    await userPage.waitForText("热门推荐");
    await userPage.click('[data-buy="p_strawberry"]');
    await userPage.waitForText("我的订单");
    await userPage.waitForText("丹东草莓 500g");

    const memberOrders = await userPage.evaluate(`fetch('/api/orders', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    const memberPayments = await userPage.evaluate(`fetch('/api/payments', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
    const cashOrder = memberOrders.find((order) =>
      order.paymentMode === "cash"
      && order.items.some((item) => item.productId === "p_strawberry")
    );
    assert.ok(cashOrder, "member should complete a cash order");
    assert.equal(cashOrder.status, "paid", "member cash order should complete payment callback");
    assert.ok(cashOrder.pickupCode, "paid member pickup order should generate a pickup code");
    assert.ok(
      memberPayments.some((payment) =>
        payment.orderId === cashOrder.id
        && payment.payScene === "goods_cash"
        && payment.status === "paid"
      ),
      "member cash order should create a paid goods payment ledger"
    );

    await runUserFlowPatrol(userPage);
    assert.deepEqual(userPage.runtimeErrors(), [], "user page should not emit runtime errors during browser patrol");

    const adminPage = await CDPPage.create(`${BASE}/admin`);
    await adminPage.evaluate(`localStorage.setItem('tggAdminRole', 'super_admin'); localStorage.removeItem('tggAdminToken')`);
    await adminPage.goto(`${BASE}/admin`);
    await adminPage.waitForExpression(`Boolean(document.querySelector('[data-admin-login]')) || Boolean(document.querySelector('.dashboard-metrics'))`);
    if (await adminPage.evaluate(`Boolean(document.querySelector('[data-admin-login]'))`)) {
      await adminPage.fillFormAndSubmit('[data-admin-login]', { username: "super_admin", password: "123456" });
    }
    await adminPage.waitForText("运营仪表盘");
    await adminPage.waitForText("最近订单");
    await adminPage.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await adminPage.click('button[data-view="coinSignin"]');
    await adminPage.waitForText("保存签到设置");
    assert.equal(await adminPage.evaluate(`document.querySelector('[data-config-form="coinSignin"] [name="enabled"]').checked`), false);
    await adminPage.fillFormAndSubmit('[data-config-form="coinSignin"]', { minRounds: 3, maxRounds: 5, intervalSeconds: 8, rewardCoins: 12, sequence: 'rewarded,interstitial,rewarded' });
    await adminPage.waitForExpression(`fetch('/api/admin/config',{headers:{Authorization:'Bearer '+localStorage.getItem('tggAdminToken')}}).then(r=>r.json()).then(c=>c.coinSignin?.minRounds===3 && c.coinSignin?.maxRounds===5)`);
    await adminPage.goto(`${BASE}/admin`);
    await adminPage.waitForText("最近订单");
    await adminPage.click('button[data-view="coinSignin"]');
    await adminPage.waitForText("保存签到设置");
    assert.equal(await adminPage.evaluate(`document.querySelector('[data-config-form="coinSignin"] [name="rewardCoins"]').value`), '12');
    await adminPage.waitForText('签到广告诊断');
    await adminPage.evaluate(`document.querySelector('[data-config-form="coinSignin"] [name="rewardCoins"]').value = '13'`);
    await adminPage.click('[data-signin-diagnostics-query]');
    await adminPage.waitForExpression(`document.querySelector('[data-signin-diagnostic-results]').textContent.includes('本次显示')`);
    assert.equal(await adminPage.evaluate(`document.querySelector('[data-config-form="coinSignin"] [name="rewardCoins"]').value`), '13', 'diagnostic refresh preserves unsaved settings');
    await adminPage.evaluate(`document.querySelector('[data-config-form="coinSignin"] [name="rewardCoins"]').value = '12'`);
    const signinScreenshot = await adminPage.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(path.join(os.tmpdir(), "tgg-coin-signin-settings.png"), Buffer.from(signinScreenshot.data, "base64"));
    await adminPage.fillFormAndSubmit('[data-config-form="coinSignin"]', { sequence: 'rewarded,interstitial', interstitialFeedFallback: true, intervalSeconds: 30, feedDisplaySeconds: 18 });
    await adminPage.waitForExpression(`fetch('/api/admin/config',{headers:{Authorization:'Bearer '+localStorage.getItem('tggAdminToken')}}).then(r=>r.json()).then(c=>c.coinSignin?.interstitialFeedFallback===true && c.coinSignin?.intervalSeconds===30 && c.coinSignin?.feedDisplaySeconds===18 && c.coinSignin?.sequence.join(',')==='rewarded,interstitial')`);
    assert.equal(await adminPage.evaluate(`document.querySelector('[name="interstitialFeedFallback"]').checked`), true);
    await adminPage.click('button[data-view="dashboard"]');
    await runAdminRepairPatrol(adminPage, userPage);
    await runAdminConsistencyPatrol(adminPage);
    await runAdminProductPatrol(adminPage, userPage);
    await runPrintingPatrol(adminPage);
    await adminPage.waitForExpression(`(() => {
      const button = document.querySelector('button[data-view="financeRefund"]');
      return Boolean(button && !button.disabled);
    })()`);
    await adminPage.click('button[data-view="financeRefund"]');
    await adminPage.waitForText("提现审批");
    await adminPage.click('[data-finance-tab="withdrawals"]');
    const pendingWithdrawal = await adminPage.evaluate(`Boolean(document.querySelector('[data-withdraw-action][data-action-type="approve"]'))`);
    if (pendingWithdrawal) {
      await adminPage.click('[data-withdraw-action][data-action-type="approve"]');
      await adminPage.waitForExpression(`!document.querySelector('[data-withdraw-action][data-action-type="approve"]').disabled`);
      await adminPage.click('[data-finance-tab="approvals"]');
      await adminPage.waitForText("复核中");
    } else {
      const withdrawals = await userPage.evaluate(`fetch('/api/withdrawals', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then((res) => res.json())`);
      assert.ok(withdrawals.some((item) => item.status === "success"), "test bypass should settle the browser withdrawal");
    }
    await adminPage.click('[data-finance-tab="approvals"]');
    await adminPage.waitForText("二级审批队列");
    assert.deepEqual(adminPage.runtimeErrors(), [], "admin page should not emit runtime errors");

    await require("./station-closure-flow").runStationClosure({ userPage, adminPage, CDPPage, base: BASE });

    const hasGarbledText = await userPage.evaluate(`/[璧鎴閫绉鍟姣浠濮鏀寰锟�]/.test(document.body.innerText)`);
    assert.equal(hasGarbledText, false, "user page should not show mojibake text");

    await userPage.close();
    await adminPage.close();
  } finally {
    await stopProcess(server);
    await stopProcess(chrome);
    removeDirBestEffort(userDataDir);
  }
});

test("cash purchase shows the missing synchronized phone and leaves orders and points unchanged", async t => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("Chrome executable not found");
  const server = startServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-purchase-gate-"));
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-allow-origins=*", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  let page;
  try {
    await waitForJson(`${BASE}/api/health`);
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    page = await CDPPage.create(`${BASE}/user?skipSplash=1`);
    await page.evaluate(`fetch('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'u_1001', password: '123456' }) }).then(res => res.json()).then(data => {
      localStorage.setItem('tggUserId', 'u_1001'); localStorage.setItem('tggUserToken', data.token); localStorage.setItem('tggUserRefreshToken', data.refreshToken);
    })`);
    await page.goto(`${BASE}/user?skipSplash=1`);
    await page.waitForText("热门推荐");
    const snapshot = `Promise.all(['/api/orders', '/api/me', '/api/products'].map(url => fetch(url, { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then(res => res.json())))`;
    const before = await page.evaluate(snapshot);
    assert.equal(before[1].isMember, true);
    await page.click('[data-buy="p_strawberry"]');
    await page.waitForText("请先授权绑定微信手机号");
    const after = await page.evaluate(snapshot);
    assert.deepEqual(after[0], before[0]);
    assert.equal(after[1].points, before[1].points);
    assert.deepEqual(after[2], before[2]);
    assert.deepEqual(page.runtimeErrors(), []);
  } finally {
    if (page) await page.close();
    await stopProcess(server); await stopProcess(chrome); removeDirBestEffort(userDataDir);
  }
});

test("advertising removal leaves user and admin navigation usable", async t => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("Chrome executable not found");
  const server = startServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-no-ads-cdp-"));
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--remote-allow-origins=*", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  let userPage, adminPage;
  try {
    await waitForJson(`${BASE}/api/health`);
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    userPage = await CDPPage.create(`${BASE}/user`);
    await userPage.waitForText("热门推荐");
    await userPage.waitForExpression(`Boolean(document.querySelector('.banner img')) && Array.from(document.querySelectorAll('#screen img')).every(img => img.complete && img.naturalWidth > 0)`);
    for (const viewport of [{ width: 390, height: 844, mobile: true }, { width: 1440, height: 900, mobile: false }]) {
      await userPage.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1 });
      assert.equal(await userPage.evaluate(`document.querySelector('#splash, [data-page="signin"], [data-action="signin"]') === null`), true);
      assert.equal(await userPage.evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
      const shot = await userPage.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      fs.writeFileSync(path.join(os.tmpdir(), `tgg-no-ads-${viewport.width}.png`), Buffer.from(shot.data, "base64"));
    }
    await userPage.click('button[data-tab="earn"]');
    await userPage.waitForText("做任务");
    await userPage.waitForExpression(`Boolean(document.querySelector('[data-task]'))`);
    assert.equal(await userPage.evaluate(`document.querySelector('[data-page="signin"]') === null && Boolean(document.querySelector('[data-task]'))`), true);
    adminPage = await CDPPage.create(`${BASE}/admin/login`);
    await adminPage.waitForExpression(`Boolean(document.querySelector('[data-admin-login]'))`);
    await adminPage.fillFormAndSubmit('[data-admin-login]', { username: "super_admin", password: "123456" });
    await adminPage.waitForText("最近订单");
    assert.equal(await adminPage.evaluate(`document.querySelector('[data-view="signinAds"]') === null`), true);
    await adminPage.click('[data-view="settings"]');
    await adminPage.waitForText("会员与支付设置");
    assert.equal(await adminPage.evaluate(`document.querySelector('[name="signinAdGroupMin"], [name="lotteryDailyLimit"]') === null`), true);
    assert.deepEqual(userPage.runtimeErrors(), []);
    assert.deepEqual(adminPage.runtimeErrors(), []);
  } finally {
    if (userPage) await userPage.close();
    if (adminPage) await adminPage.close();
    await stopProcess(server);
    await stopProcess(chrome);
    removeDirBestEffort(userDataDir);
  }
});

test("station browser locates split packages before explicit handover", async t => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("Chrome executable not found");
  const server = startServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-pickup-cdp-"));
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--remote-allow-origins=*", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  let page;
  try {
    await waitForJson(`${BASE}/api/health`);
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    page = await CDPPage.create(`${BASE}/station`);
    await page.waitForText("站点工作人员登录");
    await page.fillFormAndSubmit('#loginForm', { username: "station001", password: "123456" });
    await page.waitForText("现场操作");
    const order = await page.evaluate(`fetch('/api/station/orders',{headers:{Authorization:'Bearer '+localStorage.getItem('tggStationToken')}}).then(r=>r.json()).then(rows=>rows.find(row=>row.status==='paid'&&row.stationStatus==='expected'))`);
    assert.ok(order);
    // User-owned order read retrieves its existing code for this isolated test server.
    const code = await page.evaluate(`fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({userId:'${order.userId}',password:'123456'})}).then(r=>r.json()).then(login=>fetch('/api/orders/${order.id}',{headers:{Authorization:'Bearer '+login.token}})).then(r=>r.json()).then(row=>row.pickupCode)`);
    await page.click('[data-view="receive"]');
    await page.click(`[data-action="receive"][data-id="${order.id}"]`);
    await page.waitForExpression(`Boolean(document.querySelector('[data-package-row]'))`);
    await page.evaluate(`document.querySelectorAll('[data-package-row]').forEach((row,i)=>{row.querySelector('[name="packageShelf"]').value='A-'+(i+1);row.querySelector('[name="packageBags"]').value='2';})`);
    await page.click('[data-package-add]');
    await page.evaluate(`(()=>{const row=document.querySelector('[data-package-row]:last-child');row.querySelector('[name="packageType"]').value='chilled';row.querySelector('[name="packageShelf"]').value='C-01';row.querySelector('[name="packageBags"]').value='1';})()`);
    await page.fillFormAndSubmit('#actionForm', { condition: "normal", ...Object.fromEntries(order.items.map(item => [`quantity_${item.productId}`, String(item.quantity)])) });
    await page.waitForText("收货成功");
    await page.waitForExpression(`!document.querySelector('#actionForm')`);
    await page.click('[data-view="dashboard"]');
    await page.click('[data-action="open-pickup"]');
    await page.fillFormAndSubmit('#actionForm', { pickupCode: code });
    await page.waitForText("找到货物后，再确认交付");
    await page.waitForText("C-01");
    assert.equal(await page.evaluate(`fetch('/api/station/orders/${order.id}',{headers:{Authorization:'Bearer '+localStorage.getItem('tggStationToken')}}).then(r=>r.json()).then(o=>o.status)`), "paid");
    await page.fillFormAndSubmit('#actionForm', {});
    assert.equal(await page.evaluate(`document.querySelector('#actionForm').checkValidity()`), false);
    await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth <= innerWidth`), true);
    const screenshot = await page.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(path.join(os.tmpdir(), "tgg-pickup-locations.png"), Buffer.from(screenshot.data, "base64"));
    await page.evaluate(`document.querySelectorAll('[name="confirmedPackageIds"]').forEach(el=>el.checked=true)`);
    await page.fillFormAndSubmit('#actionForm', {});
    await page.waitForText("提货核验成功");
    await page.waitForExpression(`!document.querySelector('#actionForm')`);
    assert.equal(await page.evaluate(`fetch('/api/station/orders/${order.id}',{headers:{Authorization:'Bearer '+localStorage.getItem('tggStationToken')}}).then(r=>r.json()).then(o=>o.status)`), "completed");
    assert.deepEqual(page.runtimeErrors(), []);
  } finally {
    if (page) await page.close();
    await stopProcess(server); await stopProcess(chrome);
    removeDirBestEffort(userDataDir);
  }
});

test("station worker configuration works through admin and station browser pages", async t => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("Chrome executable not found");
  const server = startServer();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-staff-cdp-"));
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--remote-allow-origins=*", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  let adminPage, stationPage;
  try {
    await waitForJson(`${BASE}/api/health`);
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    adminPage = await CDPPage.create(`${BASE}/admin`);
    await adminPage.waitForExpression(`Boolean(document.querySelector('[data-admin-login]') || document.querySelector('.dashboard-metrics'))`);
    if (await adminPage.evaluate(`Boolean(document.querySelector('[data-admin-login]'))`)) await adminPage.fillFormAndSubmit('[data-admin-login]', { username: "super_admin", password: "123456" });
    await adminPage.waitForText("最近订单");
    await adminPage.click('[data-view="stationStaff"]');
    await adminPage.waitForText("新增工作人员");
    await adminPage.click('[data-station-edit="new"]');
    await adminPage.evaluate(`document.querySelector('[data-station-form] [name="siteIds"][value="site_001"]').checked = true`);
    await adminPage.evaluate(`document.querySelectorAll('[data-station-form] [name="permissions"]').forEach(el => el.checked = el.value === 'station:pickup')`);
    await adminPage.fillFormAndSubmit('[data-station-form]', { username: "browserworker", name: "浏览器提货员", password: "Browser-Worker-88", reason: "浏览器开通" });
    await adminPage.waitForExpression(`!document.querySelector('[data-station-form]')`);
    await adminPage.waitForText("browserworker");
    const account = await adminPage.evaluate(`fetch('/api/admin/station-accounts', {headers:{Authorization:'Bearer '+localStorage.getItem('tggAdminToken')}}).then(r=>r.json()).then(data=>data.accounts.find(row=>row.username==='browserworker'))`);
    assert.deepEqual(account.permissions, ["station:pickup"]);
    assert.deepEqual(account.siteIds, ["site_001"]);

    stationPage = await CDPPage.create(`${BASE}/station`);
    await stationPage.waitForText("站点工作人员登录");
    await stationPage.fillFormAndSubmit('#loginForm', { username: "browserworker", password: "Browser-Worker-88" });
    await stationPage.waitForText("现场操作");
    assert.equal(await stationPage.evaluate(`document.querySelector('[data-action="open-receive"]').hidden`), true);
    assert.equal(await stationPage.evaluate(`document.querySelector('[data-action="open-pickup"]').hidden`), false);
    assert.equal(await stationPage.evaluate(`document.querySelector('[data-action="open-exception"]').hidden`), true);

    await adminPage.click(`[data-station-edit="${account.id}"]`);
    await adminPage.evaluate(`document.querySelectorAll('[data-station-form] [name="permissions"]').forEach(el => el.checked = false)`);
    await adminPage.fillFormAndSubmit('[data-station-form]', { name: "浏览器只读员", reason: "撤销操作权限" });
    await adminPage.waitForExpression(`!document.querySelector('[data-station-form]')`);
    await stationPage.click('[data-action="refresh"]');
    await stationPage.waitForText("站点工作人员登录");
    await stationPage.fillFormAndSubmit('#loginForm', { username: "browserworker", password: "Browser-Worker-88" });
    await stationPage.waitForText("现场操作");
    assert.equal(await stationPage.evaluate(`document.querySelector('[data-action="open-pickup"]').hidden`), true);

    await adminPage.click(`[data-station-reset="${account.id}"]`);
    await adminPage.fillFormAndSubmit('[data-station-password]', { password: "Replacement-Worker-99", reason: "独立重置密码" });
    await adminPage.waitForExpression(`!document.querySelector('[data-station-password]')`);
    await stationPage.click('[data-action="refresh"]');
    await stationPage.waitForText("站点工作人员登录");
    await stationPage.fillFormAndSubmit('#loginForm', { username: "browserworker", password: "Replacement-Worker-99" });
    await stationPage.waitForText("现场操作");
    await adminPage.click(`[data-station-id="${account.id}"][data-station-action="status"]`);
    await adminPage.waitForExpression(`document.querySelector('[data-station-id="${account.id}"][data-station-action="status"]').dataset.status === 'active'`);
    await stationPage.click('[data-action="refresh"]');
    await stationPage.waitForText("站点工作人员登录");
    await stationPage.fillFormAndSubmit('#loginForm', { username: "browserworker", password: "Replacement-Worker-99" });
    await stationPage.waitForText("站点账号或密码错误");
    await adminPage.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
    await adminPage.click(`[data-station-edit="${account.id}"]`);
    assert.equal(await adminPage.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true);
    const screenshot = await adminPage.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
    fs.writeFileSync(path.join(os.tmpdir(), "tgg-station-staff-admin.png"), Buffer.from(screenshot.data, "base64"));
    assert.deepEqual(adminPage.runtimeErrors(), []);
    assert.deepEqual(stationPage.runtimeErrors(), []);
  } finally {
    if (adminPage) await adminPage.close();
    if (stationPage) await stationPage.close();
    await stopProcess(server); await stopProcess(chrome);
    removeDirBestEffort(userDataDir);
  }
});

async function runPrintingPatrol(page) {
  await page.click('button[data-view="printing"]');
  await page.waitForText("芯烨云小票打印");
  assert.equal(await page.evaluate(`document.querySelector('[name="paperWidth"]').value`), "80");
  await page.fillFormAndSubmit('[data-print-printer]', { name:"浏览器测试小票机",sn:"BROWSER_PRINT_80",fulfillmentType:"pickup",siteId:"site_001",copies:1,enabled:true,autoPrint:false,reason:"浏览器打印配置验收" });
  await page.waitForText("浏览器测试小票机");
  await page.waitForExpression(`Boolean(document.querySelector('[data-print-action="edit"]'))`);
  const overview = await page.evaluate(`fetch('/api/admin/printing', {headers:{Authorization:'Bearer '+localStorage.getItem('tggAdminToken')}}).then(r=>r.json())`);
  const printer = overview.printers.find(p=>p.sn==="BROWSER_PRINT_80");
  assert.ok(printer);assert.equal(printer.paperWidth,80);
  await page.click(`[data-print-action="edit"][data-print-id="${printer.id}"]`);
  assert.equal(await page.evaluate(`document.querySelector('[name="sn"]').readOnly`),true);
  await page.click(`[data-print-action="test"][data-print-id="${printer.id}"]`);
  await page.waitForText("设备测试页");
  await page.waitForText("待发送");
  await page.click('[data-print-action="cancel"]');
  await page.waitForText("已取消");
  const order = await page.evaluate(`fetch('/api/admin/orders',{headers:{Authorization:'Bearer '+localStorage.getItem('tggAdminToken')}}).then(r=>r.json()).then(rows=>rows.find(o=>o.status==='paid'&&o.fulfillmentType==='pickup'&&o.pickupSiteId==='site_001'))`);
  assert.ok(order,"expected a paid pickup order for receipt testing");
  await page.fillFormAndSubmit('[data-print-order]',{orderId:order.id,printerId:printer.id,reason:"浏览器订单打印"});
  await page.waitForText("浏览器订单打印");
  await page.waitForText("待发送");
  await page.click('[data-print-action="refresh"]');
  await page.waitForText("浏览器订单打印");
  for (const width of [1440,760,390]) {
    await page.send("Emulation.setDeviceMetricsOverride",{width,height:1000,deviceScaleFactor:1,mobile:false});
    assert.equal(await page.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`),true,`printing layout overflow at ${width}px`);
  }
  await page.send("Emulation.setDeviceMetricsOverride",{width:1440,height:1000,deviceScaleFactor:1,mobile:false});
  const screenshot=await page.send("Page.captureScreenshot",{format:"png",captureBeyondViewport:true});
  fs.writeFileSync(path.join(os.tmpdir(),"tgg-printing-admin.png"),Buffer.from(screenshot.data,"base64"));
  assert.deepEqual(page.runtimeErrors(),[]);
}

async function runAdminRepairPatrol(adminPage, userPage) {
  await adminPage.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  assert.equal(await adminPage.evaluate(`getComputedStyle(document.querySelector('.dashboard-metrics')).display`), "grid");
  assert.equal(await adminPage.evaluate(`document.querySelectorAll('.dashboard-metric').length`), 6);
  assert.equal(await adminPage.evaluate(`document.querySelectorAll('[data-dashboard-chart]').length`), 3);
  assert.equal(await adminPage.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true);
  await adminPage.click('[data-dashboard-filter][data-filter-value="today"]');
  await adminPage.waitForExpression(`document.querySelector('[data-filter-value="today"]').classList.contains('active')`);
  await adminPage.waitForExpression(`document.querySelector('[data-dashboard-range-label]').textContent === '今日'`);
  await adminPage.click('[data-dashboard-filter][data-filter-value="pure_points"]');
  await adminPage.waitForExpression(`document.querySelector('[data-filter-value="pure_points"]').classList.contains('active')`);
  assert.equal(await adminPage.evaluate(`Array.from(document.querySelectorAll('#dashboard-orders tbody tr')).every(row => row.innerText.includes('纯积分兑换'))`), true);
  await adminPage.click('[data-dashboard-save-view]');
  await adminPage.waitForText("E2E 自动确认");
  await adminPage.click('[data-dashboard-view-pin]');
  await adminPage.waitForText("取消置顶");
  await adminPage.click('[data-dashboard-filters-reset]');
  await adminPage.waitForExpression(`document.querySelector('[data-dashboard-range-label]').textContent === '近30日'`);
  await adminPage.click('[data-dashboard-view-apply]');
  await adminPage.waitForExpression(`document.querySelector('[data-dashboard-range-label]').textContent === '今日' && document.querySelector('[data-filter-value="pure_points"]').classList.contains('active')`);
  await adminPage.click('[data-dashboard-view-delete]');
  await adminPage.waitForText("暂无保存的视图");
  await adminPage.fillFormAndSubmit('[data-dashboard-range-form]', { startDate: "2000-01-01", endDate: "2000-01-02" });
  await adminPage.waitForExpression(`document.querySelector('[data-dashboard-range-label]').textContent === '2000-01-01 至 2000-01-02'`);
  assert.equal(await adminPage.evaluate(`document.querySelector('.dashboard-metric strong').textContent`), "0");
  await adminPage.waitForText("暂无数据");
  await adminPage.click('[data-dashboard-filters-reset]');
  await adminPage.waitForExpression(`document.querySelector('[data-dashboard-range-label]').textContent === '近30日'`);
  await adminPage.send("Emulation.setDeviceMetricsOverride", { width: 760, height: 1000, deviceScaleFactor: 1, mobile: false });
  assert.equal(await adminPage.evaluate(`document.documentElement.scrollWidth <= window.innerWidth`), true);
  await adminPage.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });
  await adminPage.evaluate(`window.scrollTo({ top: 0, behavior: 'instant' })`);
  const screenshot = await adminPage.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  fs.writeFileSync(path.join(os.tmpdir(), "tgg-dashboard-fixed.png"), Buffer.from(screenshot.data, "base64"));
  await adminPage.click('[data-dashboard-view="ledger"]');
  await adminPage.waitForText("支付单流水");

  await adminPage.click('button[data-view="homeOps"]');
  await adminPage.waitForText("保存首页配置");
  const homeScreenshot = await adminPage.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  fs.writeFileSync(path.join(os.tmpdir(), "tgg-home-ops-fixed.png"), Buffer.from(homeScreenshot.data, "base64"));
  await adminPage.click('[data-promotion-add]');
  await adminPage.evaluate(`(() => {
    const row = document.querySelector('[data-promotion-row]:last-child');
    row.querySelector('[name="promotionTitle"]').value = '巡检活动';
    row.querySelector('[name="promotionText"]').value = '邀请有礼';
    row.querySelector('[name="promotionPage"]').value = 'invite';
  })()`);
  await adminPage.fillFormAndSubmit('[data-config-form="home"]', {
    homeServiceBadges: "自建配送，品质保障", homePromiseTitle: "当日配送"
  });
  const invalidHomeFields = await adminPage.evaluate(`Array.from(document.querySelector('[data-config-form="home"]').querySelectorAll(':invalid')).map(field => field.name || field.type)`);
  assert.deepEqual(invalidHomeFields, [], `invalid home fields: ${invalidHomeFields.join(", ")}`);
  await adminPage.waitForText("首页配置已保存");
  await adminPage.goto(`${BASE}/admin`);
  await adminPage.waitForText("最近订单");
  await adminPage.click('button[data-view="homeOps"]');
  assert.equal(await adminPage.evaluate(`document.querySelector('[name="homePromiseTitle"]').value`), "当日配送");
  assert.equal(await adminPage.evaluate(`document.querySelectorAll('[data-promotion-row]').length`), 4);
  await adminPage.click('[data-promotion-row]:last-child [data-promotion-remove]');
  assert.equal(await adminPage.evaluate(`document.querySelectorAll('[data-promotion-row]').length`), 3);
  await adminPage.click('[data-config-form="home"] [type="reset"]');
  assert.equal(await adminPage.evaluate(`document.querySelectorAll('[data-promotion-row]').length`), 4);
  await userPage.goto(`${BASE}/user?skipSplash=1`);
  await userPage.waitForText("当日配送");
  await userPage.waitForText("巡检活动");

  await adminPage.click('button[data-view="permissions"]');
  await adminPage.click('[data-role-edit="product_admin"]');
  const roleScreenshot = await adminPage.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
  fs.writeFileSync(path.join(os.tmpdir(), "tgg-permissions-fixed.png"), Buffer.from(roleScreenshot.data, "base64"));
  await adminPage.evaluate(`document.querySelector('[name="permissions"][value="stock:write"]').checked = false`);
  await adminPage.fillFormAndSubmit('[data-role-form]', { name: "商品管理员（受限）", reason: "巡检撤销库存权限" });
  await adminPage.waitForText("角色权限已保存");
  await adminPage.goto(`${BASE}/admin`);
  await adminPage.waitForText("最近订单");
  await adminPage.click('button[data-view="permissions"]');
  await adminPage.waitForText("商品管理员（受限）");
  await adminPage.click('[data-role-edit="product_admin"]');
  assert.equal(await adminPage.evaluate(`document.querySelector('[value="stock:write"]').checked`), false);
  await adminPage.evaluate(`document.querySelector('[value="stock:write"]').checked = true`);
  await adminPage.fillFormAndSubmit('[data-role-form]', { name: "商品管理员", reason: "巡检恢复库存权限" });
  await adminPage.waitForText("角色权限已保存");
}

async function runAdminProductPatrol(adminPage, userPage) {
  await adminPage.click('button[data-view="products"]');
  await adminPage.waitForText("商品上架与销售设置");
  const form = '[data-product-create-form]';
  assert.equal((await fetch(`${BASE}/api/admin/product-images`, { method: "POST" })).status, 401);
  const invalidImageStatus = await adminPage.evaluate(`(() => {
    const body = new FormData(); body.append('file', new File(['invalid image'], 'fake.png', { type: 'image/png' }));
    return fetch('/api/admin/product-images', { method: 'POST', headers: { Authorization: 'Bearer ' + localStorage.getItem('tggAdminToken') }, body }).then(r => r.status);
  })()`);
  assert.equal(invalidImageStatus, 400, "renaming a non-image file must not bypass image validation");
  await adminPage.evaluate(`(() => {
    const file = new File([Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4xkAAAAASUVORK5CYII='), c => c.charCodeAt(0))], 'product.png', { type: 'image/png' });
    const transfer = new DataTransfer(); transfer.items.add(file);
    const input = document.querySelector('[data-product-image-upload]');
    input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await adminPage.waitForText("主图上传成功");
  const uploadedImage = await adminPage.evaluate(`document.querySelector('${form} [name="image"]').value`);
  assert.match(uploadedImage, /^\/uploads\/.+\.png$/);
  assert.equal((await fetch(`${BASE}${uploadedImage}`)).status, 200);
  await adminPage.fillFormAndSubmit(form, { name: '闭环 "鲜果"', stock: 5, reason: "浏览器保存草稿" });
  await adminPage.waitForText("商品资料已保存，尚未上架");
  const product = await adminPage.evaluate(`fetch('/api/admin/products', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggAdminToken') } }).then(r => r.json()).then(rows => rows.find(p => p.name === '闭环 "鲜果"'))`);
  assert.ok(product);
  assert.equal(product.status, "off");
  assert.equal((await fetch(`${BASE}/api/products/${product.id}`)).status, 404);
  await adminPage.click(`[data-product-edit="${product.id}"]`);
  await adminPage.fillFormAndSubmit(form, { category: "闭环新品", unit: "500g / 盒", description: "冷藏保存\n开封即食", cashPrice: 1.5, regularPrice: 2, pointsPrice: 10, reason: "完善上架资料" });
  await adminPage.waitForExpression(`document.querySelector('${form}').dataset.productId === ''`);
  await adminPage.click(`[data-product-edit="${product.id}"]`);
  assert.equal(await adminPage.evaluate(`document.querySelector('${form} [name="description"]').value`), "冷藏保存\n开封即食");
  await adminPage.click('[data-product-preview-form]');
  await adminPage.waitForExpression(`document.querySelector('[data-product-preview-dialog]').open`);
  assert.equal(await adminPage.evaluate(`document.querySelector('[data-product-preview-dialog] img').alt`), '闭环 "鲜果"');
  const screenshot = await adminPage.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(os.tmpdir(), "tgg-product-preview.png"), Buffer.from(screenshot.data, "base64"));
  await adminPage.click('[data-product-preview-close]');
  await adminPage.evaluate(`(() => { const form = document.querySelector('${form}'); form.querySelector('[name="reason"]').value = '校验并上架'; form.requestSubmit(form.querySelector('[value="on"]')); })()`);
  await adminPage.waitForText("商品已上架，用户端可查看和购买");
  assert.equal((await fetch(`${BASE}/api/products/${product.id}`)).status, 200);

  await userPage.goto(`${BASE}/user?skipSplash=1`);
  await userPage.waitForText("热门推荐");
  await userPage.click('button[data-tab="category"]');
  await userPage.waitForExpression(`Boolean(document.querySelector('[data-category-name="闭环新品"]'))`);
  await userPage.click('[data-category-name="闭环新品"]');
  await userPage.waitForText('闭环 "鲜果"');
  await userPage.click(`[data-product-open="${product.id}"]`);
  await userPage.waitForText("冷藏保存");
  assert.equal(await userPage.evaluate(`document.querySelector('.product-detail-hero img').alt`), '闭环 "鲜果"');
  await userPage.click(`[data-buy="${product.id}"]`);
  await userPage.waitForText("我的订单");
  const orders = await userPage.evaluate(`fetch('/api/orders', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then(r => r.json())`);
  const purchased = orders.find(order => order.items.some(item => item.productId === product.id));
  assert.ok(purchased, "newly published product can be purchased from the user UI");
  assert.equal(purchased.status, "paid");
  assert.equal((await (await fetch(`${BASE}/api/products/${product.id}`)).json()).stock, 4);

  await adminPage.click(`[data-product-action="${product.id}"][data-status="off"]`);
  await adminPage.waitForExpression(`Boolean(document.querySelector('[data-product-action="${product.id}"][data-status="on"]'))`);
  assert.equal((await fetch(`${BASE}/api/products/${product.id}`)).status, 404);
  assert.ok(!(await (await fetch(`${BASE}/api/products`)).json()).some(item => item.id === product.id));
  const rejected = await userPage.evaluate(`fetch('/api/orders', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') }, body: JSON.stringify({ paymentMode: 'cash', fulfillmentType: 'pickup', items: [{ productId: '${product.id}', quantity: 1 }] }) }).then(r => r.status)`);
  assert.equal(rejected, 400);
  const retained = await userPage.evaluate(`fetch('/api/orders', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggUserToken') } }).then(r => r.json()).then(rows => rows.find(order => order.id === '${purchased.id}'))`);
  assert.equal(retained.status, "paid", "unpublishing must preserve existing orders");
  await userPage.click('button[data-tab="category"]');
  await userPage.waitForExpression(`!document.querySelector('[data-product-open="${product.id}"]')`);
  assert.deepEqual(userPage.runtimeErrors(), []);
}

async function runAdminConsistencyPatrol(adminPage) {
  const views = [
    ["dashboard", "最近订单"],
    ["orders", "订单列表"],
    ["stateMachine", "订单状态流转"],
    ["deliveryTeam", "配送员"],
    ["products", "商品上架与销售设置"],
    ["pointsExchange", "纯积分兑换设置"],
    ["homeOps", "保存首页配置"],
    ["users", "用户列表"],
    ["customerTickets", "客服/反馈/合作/招聘工单"],
    ["agentsPickup", "自提点与代理"],
    ["taskReview", "任务提交审核"],
    ["financeRefund", "提现审批"],
    ["ledger", "支付单流水"],
    ["ranking", "月榜规则"],
    ["permissions", "角色权限矩阵"],
    ["exceptions", "异常补偿"],
    ["settings", "会员与支付设置"]
  ];

  for (const [view, text] of views) {
    await adminPage.click(`button[data-view="${view}"]`);
    await adminPage.waitForText(text);
  }

  await adminPage.click('button[data-view="orders"]');
  await adminPage.waitForText("山东京富士苹果");
  await adminPage.waitForText("待配送");
  await adminPage.click('button[data-view="products"]');
  await adminPage.waitForText("丹东草莓 500g");
  await adminPage.click('button[data-view="pointsExchange"]');
  await adminPage.waitForText("精品香蕉 2斤");
  await adminPage.click('button[data-view="taskReview"]');
  await adminPage.waitForText("审核中");
  await adminPage.click('button[data-view="customerTickets"]');
  await adminPage.waitForText("巡检客服工单");
  await adminPage.waitForText("巡检反馈");
  await adminPage.click('[data-ticket-action][data-action-type="resolved"]');
  await adminPage.waitForText("已处理完成");
  await adminPage.click('button[data-view="users"]');
  await adminPage.waitForText("续 1 月");
  await adminPage.click('[data-user-action][data-action-type="extend"]');
  await adminPage.waitForText("月会员");
  await adminPage.waitForExpression(`fetch('/api/admin/users', { headers: { Authorization: 'Bearer ' + localStorage.getItem('tggAdminToken') } })
    .then(res => res.json()).then(users => users.filter(user => user.isMember).every(user => user.pospalMembershipSync?.status === 'synced'))`, 20000);
  await adminPage.click('button[data-view="agentsPickup"]');
  await adminPage.fillFormAndSubmit("[data-pickup-create-form]", {
    name: "巡检自提站",
    address: "师大南门巡检点",
    contactName: "巡检代理",
    contactPhone: "13800003333",
    enabled: true
  });
  await adminPage.waitForText("巡检自提站");
  await adminPage.click('button[data-view="deliveryTeam"]');
  await adminPage.fillFormAndSubmit("[data-delivery-team-create-form]", {
    name: "巡检配送队",
    serviceArea: "师大南区 3km",
    enabled: true
  });
  await adminPage.waitForText("巡检配送队");
  await adminPage.click('button[data-view="financeRefund"]');
  await adminPage.waitForText("退款审批");
  await adminPage.waitForText("提现审批");
  await adminPage.click('button[data-view="ledger"]');
  await adminPage.waitForText("会员开通");
  await adminPage.waitForText("现金购物");
  await adminPage.click('button[data-view="settings"]');
  await adminPage.waitForText("纯积分兑换不允许现金补差");
}

async function runUserFlowPatrol(userPage) {
  await userPage.click('button[data-tab="profile"]');
  await userPage.waitForText("我的订单");
  await userPage.click('[data-page="address"]');
  await userPage.waitForText("新增地址");
  await userPage.fillFormAndSubmit("[data-address-form]", {
    receiverName: "测试收货人",
    mobile: "13900001111",
    province: "江苏省",
    city: "南京市",
    district: "栖霞区",
    detail: "师大测试宿舍 8 栋 808",
    isDefault: true
  });
  await userPage.waitForText("地址已新增");
  await userPage.waitForText("测试收货人");

  await userPage.click('button[data-tab="home"]');
  await userPage.waitForText("热门推荐");
  assert.equal(await userPage.evaluate(`document.querySelector('[data-page="signin"]') === null && document.querySelector('#splash') === null`), true);

  await userPage.click('button[data-tab="earn"]');
  await userPage.waitForText("做任务");
  await userPage.click("[data-task]");
  await userPage.waitForText("任务详情");
  await userPage.click('[data-page="taskSubmit"]');
  await userPage.waitForText("确认提交");
  await userPage.fillFormAndSubmit("[data-submit-task]", {
    name: "测试用户",
    mobile: "13900001111",
    images: "https://example.com/proof.png",
    text1: "浏览器巡检任务提交"
  });
  await userPage.waitForText("任务已提交");
  await userPage.waitForText("审核中");

  await userPage.click('button[data-tab="home"]');
  await userPage.waitForText("热门推荐");
  await userPage.click('[data-page="invite"]');
  await userPage.waitForText("我的邀请码");
  await userPage.click('button[data-tab="home"]');
  await userPage.waitForText("热门推荐");
  await userPage.click('[data-page="pickupSite"]');
  await userPage.waitForText("师大自提站");

  await userPage.click('button[data-tab="home"]');
  await userPage.waitForText("热门推荐");
  await userPage.click('img[data-product-open="p_apple"]');
  await userPage.waitForText("商品保障");
  await userPage.click('[data-cart-product="p_apple"]');
  await userPage.waitForText("已加入购物车");
  await userPage.click('button[data-tab="cart"]');
  await userPage.waitForExpression(`Boolean(document.querySelector('[data-page="checkoutPickup"]'))`);
  await userPage.click('[data-page="checkoutPickup"]');
  await userPage.waitForText("确认订单");
  await userPage.click('[data-page="checkoutDelivery"]');
  await userPage.waitForText("送货上门");
  await userPage.waitForText("师大测试宿舍 8 栋 808");
  await userPage.click('[data-checkout-submit="delivery"]');
  await userPage.waitForText("我的订单");
  await userPage.waitForText("山东京富士苹果");
  await userPage.waitForText("待配送");

  await userPage.click("[data-order-open]");
  await userPage.waitForText("订单详情");
  await userPage.click("[data-refund]");
  await userPage.waitForText("退款申请已提交");
  await userPage.waitForText("退款处理中");

  await userPage.click('button[data-tab="profile"]');
  await userPage.waitForText("我的订单");
  await userPage.click('[data-page="membership"]');
  await userPage.waitForText("会员剩余");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="pointsLedger"]');
  await userPage.waitForText("积分明细");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="payments"]');
  await userPage.waitForText("支付记录");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="withdraw"]');
  await userPage.waitForText("可提现余额");
  await userPage.evaluate(`document.querySelector('#withdrawAmount').value = '1'`);
  await userPage.click('[data-action="withdraw"]');
  await userPage.waitForText("提现申请已提交");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="ranking"]');
  await userPage.waitForText("积分排行榜");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="agentScan"]');
  await userPage.waitForText("代理核销");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="refund"]');
  await userPage.waitForText("退款规则");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="customerService"]');
  await userPage.waitForText("在线客服");
  await userPage.fillFormAndSubmit("[data-ticket-form]", {
    subject: "巡检客服工单",
    contactName: "巡检用户",
    contactPhone: "13900002222",
    content: "巡检客服工单：订单配送咨询"
  });
  await userPage.waitForText("已提交，后台客服会跟进处理");
  await userPage.waitForText("巡检客服工单");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="feedback"]');
  await userPage.waitForText("提交反馈");
  await userPage.fillFormAndSubmit("[data-ticket-form]", {
    subject: "巡检反馈",
    contactName: "巡检用户",
    contactPhone: "13900002222",
    content: "巡检反馈：页面体验建议"
  });
  await userPage.waitForText("巡检反馈");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="business"]');
  await userPage.waitForText("合作申请");
  await userPage.click('button[data-tab="profile"]');
  await userPage.click('[data-page="recruiting"]');
  await userPage.waitForText("招聘岗位");
}

test("product document import reports bad fields, imports drafts and exports the template XLS", async (t) => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("Chrome executable not found; skipping browser E2E");
  const XLSX = require("xlsx");
  const headers = ["名称（必填）", "分类（必填）", "条码", "规格", "主单位", "库存量", "进货价（必填）", "销售价（必填）", "批发价", "会员价", "会员折扣", "库存上限", "库存下限", "品牌", "供货商", "生产日期", "保质期"];
  const testDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-product-import-"));
  const writeFile = (name, row) => {
    const book = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([headers, Array(9).fill("").concat("如需会员价，会员折扣填“否”"), row]), "商品");
    const filename = path.join(testDir, name);
    XLSX.writeFile(book, filename, { bookType: "biff8" });
    return filename;
  };
  const good = ["浏览器导入测试苹果", "水果", "0000098765432", "500g", "盒", "", 3.5, 10, 6, 8, "否", 100, 5, "果园", "浏览器供货商", "2026-11-19", "30天"];
  const bad = good.slice(); bad[0] = ""; bad[7] = "价格错误".repeat(31);
  const invalidFile = writeFile("错误商品.xls", bad), validFile = writeFile("商品.xls", good);
  const server = startServer();
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--disable-background-networking", "--disable-extensions", "--remote-allow-origins=*",
    `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${path.join(testDir, "profile")}`, "about:blank"], { stdio: "ignore", windowsHide: true });
  let page;
  try {
    await waitForJson(`${BASE}/api/health`);
    await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    page = await CDPPage.create(`${BASE}/admin`);
    await page.waitForExpression(`Boolean(document.querySelector('[data-admin-login]'))`);
    await page.fillFormAndSubmit('[data-admin-login]', { username: "super_admin", password: "123456" });
    await page.waitForExpression(`Boolean(document.querySelector('.dashboard-metrics'))`);
    await page.click('button[data-view="products"]');
    await page.waitForText("Excel 批量导入商品");
    const products = () => page.evaluate(`fetch('/api/admin/products', {headers:{Authorization:'Bearer '+localStorage.getItem('tggAdminToken')}}).then(r=>r.json())`);
    const before = await products();
    const upload = async filename => {
      const { root } = await page.send("DOM.getDocument");
      const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector: '[data-product-import-preview] input[type="file"]' });
      await page.send("DOM.setFileInputFiles", { nodeId, files: [filename] });
      await page.evaluate(`document.querySelector('[data-product-import-preview]').requestSubmit()`);
      await page.waitForExpression(`!document.querySelector('[data-product-import-preview] button').disabled`);
    };
    await upload(invalidFile);
    await page.waitForText("本批次未导入任何商品");
    const errors = await page.evaluate(`document.querySelector('.product-import-result').innerText`);
    assert.match(errors, /第 3 行/); assert.match(errors, /名称（必填）/); assert.match(errors, /必填项不能为空/);
    assert.match(errors, /销售价（必填）/); assert.match(errors, /最多 120/);
    assert.equal(await page.evaluate(`Boolean(document.querySelector('[data-product-import-commit]'))`), false);
    assert.deepEqual(await products(), before, "invalid workbook must not mutate products");
    await upload(validFile);
    await page.waitForText("确认导入 1 个下架草稿");
    await page.waitForText("未填写库存");
    assert.equal(await page.evaluate(`document.querySelector('[data-product-import-commit] [name="acknowledgeWarnings"]').required`), true);
    await page.fillFormAndSubmit('[data-product-import-commit]', { reason: "浏览器导入验收", acknowledgeWarnings: true });
    await page.waitForText("成功导入 1 个商品");
    const after = await products();
    assert.equal(after.length, before.length + 1);
    const imported = after.find(p => p.name === good[0]);
    assert.equal(imported.status, "off"); assert.equal(imported.barcode, good[2]);
    assert.equal(imported.cashPrice, 8); assert.equal(imported.stock, 0); assert.equal(imported.importDetails.costPrice, 3.5);
    await page.click(`[data-product-edit="${imported.id}"]`);
    await page.waitForText("查看原始导入资料");
    await page.evaluate(`document.querySelector('#product-editor details').open = true`);
    await page.waitForText("浏览器供货商");
    await page.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: testDir });
    await page.click('[data-product-export]');
    const downloaded = path.join(testDir, "商品数据.xls"), deadline = Date.now() + 8000;
    while (!fs.existsSync(downloaded) && Date.now() < deadline) await sleep(100);
    assert.ok(fs.existsSync(downloaded), "export button must download the XLS attachment");
    const exportedBook = XLSX.readFile(downloaded), sheet = exportedBook.Sheets[exportedBook.SheetNames[0]];
    const exportedRows = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: "" });
    assert.deepEqual(exportedRows[0], headers); assert.equal(exportedRows.length, after.length + 1);
    assert.ok(exportedRows.every(row => row.length === 17));
    const exported = exportedRows.find(row => row[0] === good[0]);
    assert.equal(exported[2], good[2]); assert.equal(exported[5], 0); assert.equal(exported[6], 3.5);
    assert.equal(exported[14], "浏览器供货商");
    const original = exportedRows.find(row => row[0] === "丹东草莓 500g");
    assert.equal(original[6], ""); assert.equal(original[14], "");
    const updateRow = good.slice(); updateRow[7] = "零售 VIP <优惠>"; updateRow[9] = "会员专享 & ABC"; updateRow[8] = "";
    await upload(writeFile("覆盖商品.xls", updateRow));
    await page.waitForText("预计新增 0 个，覆盖 1 个");
    assert.equal(await page.evaluate(`Boolean(document.querySelector('.product-import-result script'))`), false);
    const previewHtml = await page.evaluate(`document.querySelector('.product-import-result').innerHTML`);
    assert.ok(previewHtml.includes("&lt;优惠&gt;"));
    await page.fillFormAndSubmit('[data-product-import-commit]', { reason: "覆盖导入验收", acknowledgeWarnings: true });
    await page.waitForText("成功导入 1 个商品（新增 0 个，覆盖 1 个）");
    const updated = await products(), overwritten = updated.find(p => p.id === imported.id);
    assert.equal(updated.length, after.length); assert.equal(overwritten.cashPrice, 0);
    assert.equal(overwritten.cashPriceText, updateRow[9]); assert.equal(overwritten.regularPrice, updateRow[7]);
    await page.evaluate(`fetch('/api/admin/users/u_1001', {method:'PATCH',headers:{'Content-Type':'application/json',Authorization:'Bearer '+localStorage.getItem('tggAdminToken')},body:JSON.stringify({memberMonths:1,reason:'浏览器验证银豹同步显示',idempotencyKey:crypto.randomUUID()})}).then(r=>{if(!r.ok)throw new Error('membership setup failed')})`);
    await page.click('#refresh');
    await page.click('button[data-view="users"]');
    await page.waitForText("银豹同步");
    await page.waitForText("待同步");
    await page.waitForText("未入队");
    await page.waitForText("写入后已回查确认");
    assert.deepEqual(page.runtimeErrors(), []);
  } finally {
    page?.close();
    await stopProcess(chrome); await stopProcess(server);
    removeDirBestEffort(testDir);
  }
});

test("admin sets listed product purchase limits and the saved quota survives page reload", async t => {
  const chromePath = findChrome();
  if (!chromePath) return t.skip("Chrome executable not found; skipping browser E2E");
  const server = startServer(), userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tgg-quota-cdp-"));
  const chrome = spawn(chromePath, ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--disable-extensions", "--remote-allow-origins=*", `--remote-debugging-port=${CDP_PORT}`, `--user-data-dir=${userDataDir}`, "about:blank"], { stdio: "ignore" });
  let page;
  try {
    await waitForJson(`${BASE}/api/health`); await waitForJson(`http://127.0.0.1:${CDP_PORT}/json/version`);
    page = await CDPPage.create(`${BASE}/admin`);
    await page.waitForText("管理员登录");
    await page.fillFormAndSubmit('[data-admin-login]', { username: "super_admin", password: "123456" });
    await page.waitForExpression(`Boolean(document.querySelector('.dashboard-metrics'))`); await page.click('button[data-view="products"]');
    await page.waitForText("商品上架与销售设置");
    await page.click('[data-product-limit="p_apple"]');
    await page.waitForText("限购设置已保存");
    await page.waitForExpression(`document.querySelector('[data-product-row="p_apple"]').innerText.includes('每人累计 2 件')`);
    assert.equal(await page.evaluate(`document.querySelector('[data-product-row="p_apple"]').innerText.includes('上架')`), true);
    await page.click('[data-product-preview="p_apple"]');
    await page.waitForText("每人累计限购 2 件"); await page.click('[data-product-preview-close]');
    await page.click('[data-product-edit="p_apple"]');
    assert.equal(await page.evaluate(`document.querySelector('#product-editor [name="purchaseLimit"]').value`), '2');
    await page.goto(`${BASE}/admin`); await page.waitForExpression(`Boolean(document.querySelector('.dashboard-metrics'))`);
    await page.click('button[data-view="products"]');
    await page.waitForExpression(`document.querySelector('[data-product-row="p_apple"]').innerText.includes('每人累计 2 件')`);
    assert.deepEqual(page.runtimeErrors(), []);
  } finally {
    page?.close(); await stopProcess(chrome); await stopProcess(server); removeDirBestEffort(userDataDir);
  }
});

class CDPPage {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.loadResolvers = [];
    this.logs = [];
    ws.onmessage = (event) => this.handleMessage(JSON.parse(event.data));
  }

  static async create(url) {
    const target = await createTarget(url);
    const ws = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const page = new CDPPage(ws);
    await page.send("Page.enable");
    await page.send("Runtime.enable");
    await page.send("Log.enable").catch(() => {});
    page.ws.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.method === "Page.javascriptDialogOpening") {
        page.logs.push(`dialog.${message.params?.type || "unknown"}: ${message.params?.message || ""}`);
        page.send("Page.handleJavaScriptDialog", { accept: true, promptText: /每人累计限购数量/.test(message.params?.message || '') ? '2' : /请输入本次退货数量/.test(message.params?.message || '') ? '1' : "E2E 自动确认" }).catch(() => {});
      }
    });
    await page.goto(url);
    return page;
  }

  handleMessage(message) {
    if (message.id && this.pending.has(message.id)) {
      const { resolve, reject } = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) reject(new Error(message.error.message));
      else resolve(message.result);
      return;
    }
    if (message.method === "Page.loadEventFired") {
      const resolvers = this.loadResolvers.splice(0);
      for (const resolve of resolvers) resolve();
    }
    if (message.method === "Runtime.exceptionThrown") {
      const details = message.params?.exceptionDetails || {};
      const exception = details.exception || {};
      const location = [details.url, details.lineNumber != null ? details.lineNumber + 1 : null, details.columnNumber != null ? details.columnNumber + 1 : null].filter(Boolean).join(":");
      this.logs.push(`exception: ${exception.description || details.text || "Runtime exception"}${location ? ` @ ${location}` : ""}`);
    }
    if (message.method === "Runtime.consoleAPICalled") {
      const args = message.params?.args?.map((arg) => arg.value || arg.description).filter(Boolean).join(" ");
      this.logs.push(`console.${message.params?.type || "log"}: ${args}`);
    }
    if (message.method === "Log.entryAdded") {
      this.logs.push(`log.${message.params?.entry?.level || "info"}: ${message.params?.entry?.text || ""}`);
    }
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 8000);
    });
  }

  async goto(url) {
    await this.send("Page.bringToFront");
    const loaded = new Promise((resolve) => this.loadResolvers.push(resolve));
    await this.send("Page.navigate", { url });
    await loaded;
  }

  async click(selector) {
    await this.send("Page.bringToFront");
    await this.waitForExpression(`Boolean(document.querySelector(${JSON.stringify(selector)}))`);
    await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) throw new Error('Missing selector: ${selector}');
      el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
      return true;
    })()`);
  }

  async fillFormAndSubmit(selector, values) {
    await this.evaluate(`(() => {
      const form = document.querySelector(${JSON.stringify(selector)});
      if (!form) throw new Error('Missing form: ${selector}');
      const values = ${JSON.stringify(values)};
      for (const [name, value] of Object.entries(values)) {
        const field = form.querySelector('[name="' + name + '"]');
        if (!field) continue;
        if (field.type === 'checkbox') field.checked = Boolean(value);
        else field.value = value;
        field.dispatchEvent(new Event('input', { bubbles: true }));
        field.dispatchEvent(new Event('change', { bubbles: true }));
      }
      form.requestSubmit();
      return true;
    })()`);
  }

  async waitForText(text, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.evaluate(`document.body && document.body.innerText.includes(${JSON.stringify(text)})`);
      if (found) return;
      await sleep(100);
    }
    const body = await this.evaluate(`document.body ? document.body.innerText.slice(0, 1000) : ''`);
    throw new Error(`Timed out waiting for text: ${text}\n${body}\nBrowser logs:\n${this.logs.slice(-10).join("\n")}`);
  }

  async waitForExpression(expression, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const result = await this.evaluate(expression);
      if (result) return;
      await sleep(100);
    }
    throw new Error(`Timed out waiting for expression: ${expression}`);
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.text || "Runtime evaluation failed");
    }
    return result.result?.value;
  }

  runtimeErrors() {
    return this.logs.filter((entry) =>
      entry.startsWith("exception:")
      || entry.startsWith("console.error:")
    );
  }

  close() {
    this.ws.close();
  }
}

function startServer(withPospalFixture = false) {
  return spawn(process.execPath, [...(withPospalFixture ? ["--require", "./test/helpers/pospal-purchase-fixture.js"] : []), "server.js"], {
    cwd: path.resolve(__dirname, "..", ".."),
    env: {
      ...process.env,
      TGG_LOAD_DOTENV: "0",
      XPYUN_ENABLED: "0",
      XPYUN_USER: "",
      XPYUN_USER_KEY: "",
      TGG_TASK_PLATFORM_BASE_URL: "",
      TGG_TASK_PLATFORM_APPID: "",
      TGG_TASK_PLATFORM_KEY: "",
      PORT: String(APP_PORT),
      TGG_STORE_MODE: "memory",
      TGG_TEST_BYPASS_ENABLED: "1"
    },
    stdio: "ignore"
  });
}

async function createTarget(url) {
  const endpoint = `http://127.0.0.1:${CDP_PORT}/json/new?${encodeURIComponent(url)}`;
  const res = await fetch(endpoint, { method: "PUT" });
  if (!res.ok) throw new Error(`Failed to create CDP target: ${res.status}`);
  return res.json();
}

async function waitForJson(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return res.json();
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function stopProcess(child) {
  if (!child || child.killed) return Promise.resolve();
  return new Promise((resolve) => {
    child.once("exit", resolve);
    child.kill();
    setTimeout(resolve, 1200);
  });
}

function removeDirBestEffort(dir) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch {
      // Chrome may release profile files a moment after process exit on Windows.
    }
  }
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.PROGRAMFILES || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.PROGRAMFILES || "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env["PROGRAMFILES(X86)"] || "", "Microsoft", "Edge", "Application", "msedge.exe")
  ].filter(Boolean);
  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}
