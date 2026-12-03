import { signinDiagnosticsPanel } from './signin-diagnostics.js';
export function signinSettings(state, escape, can) {
  const c = { enabled: false, minRounds: 2, maxRounds: 4, intervalSeconds: 30, rewardCoins: 10, sequence: ["rewarded", "interstitial"], interstitialFeedFallback: false, ...(state.config?.coinSignin || {}) };
  const input = (label, key, min, max) => `<label>${label}<input type="number" name="${key}" min="${min}" max="${max}" step="1" required value="${escape(c[key])}"></label>`;
  return `<section class="panel"><div class="panel-head"><h2>签到设置</h2><span>完整完成全部轮次后发放固定积分</span></div>
    ${state.configError ? `<p role="alert">${escape(state.configError)}</p>` : ""}
    <div class="note">广告完成核对：${!state.config?.coinSigninVerificationReady ? "尚未配置，签到暂不可用" : state.config.coinSigninVerificationMode === 'wechat_client' ? '微信 SDK 完成回调，服务端校验步骤令牌、顺序、时间和每日奖励幂等；此模式不提供广告平台签名凭据' : '独立服务端广告验证'}。未完整观看、无填充或加载失败不计入完成；横幅和信息流仅展示，不参与轮数。</div>
    <form class="config-form" data-config-form="coinSignin"><fieldset class="settings-group" ${!can("config:write") || state.configError ? "disabled" : ""}>
    <label class="check"><input type="checkbox" name="enabled" ${c.enabled ? "checked" : ""}>开启积分签到</label>
    <label class="check"><input type="checkbox" name="interstitialFeedFallback" ${c.interstitialFeedFallback ? 'checked' : ''}>插屏无法展示时，改为展示 30 秒信息流广告</label>
    ${input("最少轮数（包含下限）", "minRounds", 1, 10)}${input("最多轮数（包含上限）", "maxRounds", 1, 10)}
    ${input("轮间倒计时 / 秒", "intervalSeconds", 0, 300)}${input("签到固定奖励 / 积分", "rewardCoins", 1, 100000)}
    <label>每轮广告顺序<textarea name="sequence" rows="3" required>${escape(c.sequence.join(","))}</textarea><small>默认 rewarded,interstitial：先完整观看激励，再优先展示插屏。开启信息流替代时必须使用此顺序；插屏加载、展示失败、不支持或启动超时，改为展示 30 秒信息流，再执行上方轮间倒计时（本次需求为 30 秒）。信息流未加载或未完整展示不计入一轮。进入签到页不自动弹广告，新配置影响新签到。</small></label>
    ${[["bannerAdUnitId", "横幅广告位"], ["feedAdUnitId", "信息流广告位"], ["interstitialAdUnitId", "插屏广告位"], ["rewardedAdUnitId", "激励视频广告位"]].map(([key, label]) => `<label>${label}<input name="${key}" maxlength="71" placeholder="adunit-…（未开通可留空）" value="${escape(c[key] || "")}"></label>`).join("")}
    <p class="note">开始签到时由服务器在范围内随机确定轮数；刷新、退出和重试均不重抽。仅完整完成一组才计入一轮；全部完成后领取一次固定积分，进入用户积分余额与流水，无邀请分润。新配置仅影响新签到，关闭活动暂停继续观看；已完成全部轮数仍可领取。历史金币记录保留。</p>
    <button class="action" type="submit">保存签到设置</button></fieldset></form></section>${can('config:read') ? signinDiagnosticsPanel() : ''}`;
}
