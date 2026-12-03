const defaults = Object.freeze({ enabled: false, minRounds: 2, maxRounds: 4, intervalSeconds: 30, rewardCoins: 10,
  sequence: ["rewarded", "interstitial"], interstitialFeedFallback: false, feedDisplaySeconds: 30,
  bannerAdUnitId: "", feedAdUnitId: "", interstitialAdUnitId: "", rewardedAdUnitId: "" });
const adFields = ["bannerAdUnitId", "feedAdUnitId", "interstitialAdUnitId", "rewardedAdUnitId"];
function config(state) { return { ...defaults, ...(state.config.coinSignin || {}) }; }
function validate(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "签到配置格式无效";
  if (Object.keys(value).some(key => !Object.hasOwn(defaults, key) && key !== 'rewardAsset')) return "签到配置包含不支持的字段";
  if (value.rewardAsset !== undefined && !['points', 'coins'].includes(value.rewardAsset)) return "签到奖励类型无效";
  if (typeof value.enabled !== "boolean") return "请选择签到开关";
  if (value.interstitialFeedFallback !== undefined && typeof value.interstitialFeedFallback !== 'boolean') return '请选择插屏失败后的信息流替代开关';
  if (value.feedDisplaySeconds !== undefined && (!Number.isSafeInteger(value.feedDisplaySeconds) || value.feedDisplaySeconds < 1 || value.feedDisplaySeconds > 300)) return '信息流展示倒计时须为 1 至 300 的整数秒';
  for (const [key, min, max] of [["minRounds", 1, 10], ["maxRounds", 1, 10], ["intervalSeconds", 0, 300], ["rewardCoins", 1, 100000]]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < min || value[key] > max) return `${key} 须为 ${min} 至 ${max} 的整数`;
  }
  if (value.minRounds > value.maxRounds) return "最少轮数不能大于最多轮数";
  if (!Array.isArray(value.sequence) || !value.sequence.length || value.sequence.length > 6
    || value.sequence.some(type => !["interstitial", "rewarded"].includes(type)) || !value.sequence.includes("rewarded")) return "每轮须包含 1 至 6 个有序广告，且至少有一个激励视频";
  for (const key of adFields) if (typeof value[key] !== "string" || (value[key] && !/^adunit-[a-zA-Z0-9]{8,64}$/.test(value[key]))) return "广告位 ID 格式无效，请填写微信广告位 ID 或留空";
  if (value.enabled && (!value.rewardedAdUnitId || (value.sequence.includes("interstitial") && !value.interstitialAdUnitId))) return "开启前请配置所需的激励与插屏广告位";
  if (value.interstitialFeedFallback && (value.sequence.join(',') !== 'rewarded,interstitial' || value.enabled && !value.feedAdUnitId)) return '信息流替代流程须为激励、插屏顺序，并配置好信息流广告位';
  return null;
}
module.exports = { defaults, config, validate };
