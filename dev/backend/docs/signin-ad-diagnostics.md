# 签到广告诊断（2026-12-01）

当前小程序签到使用 `SIGNIN_AD_VERIFICATION_MODE=wechat_client`：原生 SDK 回调配合服务端校验步骤令牌、顺序、最小耗时和每日奖励幂等。SDK 回调不是微信广告平台的签名凭据。新会话奖励进入积分；旧会话保留开始时的配置和进度。

## 查询入口

后台 → 签到设置 → 签到广告诊断 → 查询 / 刷新，需要 `config:read`。可按北京时间日期、广告类型、记录来源、正式/体验/开发版、版本号、匿名用户标识、会话和异常筛选。每次默认最新 100 条，API 最多 200 条。刷新诊断不重新渲染签到设置表单。

`source=client` 为手机端自行报告的 SDK 事件，`source=server` 为业务请求处理结果。诊断事件不改变轮次、完成凭据或积分。

| 事件 / 代码 | 含义与排查方向 |
| --- | --- |
| load_start → error，1004 | 微信暂无可展示广告；不等于项目校验失败 |
| show_start → error，2002 | 微信实际限制插屏，保留已完成步骤，等待 60 秒后重试；正常关闭广告不预设这段等待 |
| show_success | SDK 的 show Promise 返回成功，不能单独证明实际曝光或完整观看 |
| close，isEnded=false | 激励视频提前关闭，不提交完成核对 |
| close，isEnded=true → 服务端 step accepted | 手机报告完整观看，随后业务核对通过 |
| STEP_TOKEN_INVALID / STEP_TOO_EARLY / STEP_NOT_COMPLETED | 分别为步骤令牌无效、耗时不足、未完整观看 |
| SESSION_CHANGED / ATTEMPT_EXPIRED / STEP_ORDER_INVALID | 会话日期变化、本轮过期或步骤顺序错误 |
| SIGNIN_BUSY | 同一用户已有请求处理中；不同用户排队处理 |

缺失后续事件也可能是断网、退出或进程终止，不能仅靠日志缺失断定广告失败。历史未采集的手机端事件无法补录。

旧流程中，广告关闭后允许直接尝试下一步骤；仅 SDK 返回 2001/2002/2003 后采用 60 秒退避，1000/1003/1004 后采用 30 秒退避。退避时间为项目重试策略，不代表微信保证等待后一定能展示。后台配置的轮间等待独立执行，已开始的会话仍使用原配置快照。2026-12-03 新流程开启信息流替代后，插屏失败直接切换信息流，详见 [签到广告流程调整](signin-ad-flow-20261203.md)。此变更需要更新小程序包。

## 接口与数据保护

成功的 `POST /api/coin-signin/begin` 额外返回 `diagnosticToken`，使用独立 HMAC 签名域，绑定用户、会话、轮次、尝试、步骤及广告类型，24 小时过期。它只能提交诊断，不能代替 `completionToken`。

`POST /api/coin-signin/ad-events` 需要用户登录，格式：

```json
{
  "diagnosticToken": "begin 返回的诊断令牌",
  "metadata": { "envVersion": "release", "appVersion": "1.0.0", "platform": "android", "wechatVersion": "8.0.80", "sdkVersion": "3.11.0" },
  "events": [{ "event": "error", "phase": "load", "elapsedMs": 120, "errCode": 1004 }]
}
```

单次 1～32 个事件，阶段为 create/load/show/active。事件包括 created、load_start、load_success、show_start、show_success、close、error、cancel、timeout、unsupported。接口按客户端地址每分钟最多 120 次，另有写入队列上限。手机按生命周期批量提交，队列最多 64 个事件；网络失败短暂重试一次，后续事件继续触发提交。队列不持久化；账号切换后不提交旧账号事件。请求超时为 5 秒，诊断失败不阻止业务。

`GET /api/admin/coin-signin/ad-events` 需要后台 `config:read`，可选参数 `date`、`adType`、`source`、`envVersion`、`appVersion`、`userRef`、`sessionId`、`errors=1`、`limit`。时间存储为 UTC ISO，后台显示北京时间。

日志仅保存字段白名单及用户 ID 的 SHA-256 截断标识，不存令牌、OpenID、手机号、IP、原始 SDK 报文、请求体或异常堆栈。正式版、体验版及版本号均为手机端报告信息。

## 存储与部署

默认目录 `dev/backend/data/signin-ad-logs/`，可用 `TGG_SIGNIN_AD_LOG_DIR` 指定。服务账号需要写入权限。三个 JSONL 文件按容量轮换，每个最多 2 MiB，总量最多约 6 MiB；保留时间取决于流量，不承诺固定天数。重启后可读取旧文件。日志不进入业务状态快照，写入失败只输出限频提示，不回滚签到或积分。

后端部署后开始记录服务端请求。手机端生命周期采集须重新上传小程序并发布/切换对应版本；只部署后端不能更新正式版小程序。保持原广告位、轮间等待、活动开关及已有会话，不需要迁移或重置签到进度。

签到业务继续采用单写实例。不同用户的签到事务在同一状态对象上排队执行，避免全量回滚覆盖他人进度；同一用户并行请求返回 409 `SIGNIN_BUSY`。持久化失败释放队列并按原逻辑回滚，领取幂等键不变。
