# 支付分阶段耗时记录（2026-12-04）

用于定位“点击支付后等待几秒才拉起微信支付”的服务端耗时。本次只增加诊断，不合并请求，不跳过会员/手机号核验，不改变下单、支付幂等、验签或保存顺序。

## 记录范围

记录创建订单、创建/复用支付单、发起 LFWin 支付、查单、关单和支付通知接口。每个 HTTP 请求生成独立 `traceId`，响应头为 `X-Payment-Trace-Id`；由服务端确认的 `orderId`、`payNo` 将多次请求关联到同一订单。不会采用客户端提供的请求标识作为可信关联依据。

| 阶段 | 记录含义 |
| --- | --- |
| purchase.eligibility | 完整购买资格核验，包含本地检查和银豹查询；与下行银豹阶段嵌套，不能重复相加 |
| pospal.customer_lookup | 等待银豹会员查询返回的耗时，包括网络、远端处理及客户端解析 |
| database.save | 每次 saveState 调用的完整保存耗时，包括序列化、保存队列等待、连接/写入；记录 pg/sqlite/json/memory 驱动，不等同于单条 SQL 的纯数据库执行时间 |
| lfwin.sign | 本地签名处理耗时 |
| lfwin.request | 等待 LFWin 下单/查单等请求返回的耗时，包括网络、通道处理、响应读取及解析 |
| lfwin.validate | 本地业务返回码及签名校验，保留 error 状态但不保存原始异常文本 |

每个阶段包含相对请求开始时间 `offsetMs`、`durationMs`、成功/拒绝/错误状态；LFWin 阶段另标记 mini_pay、query、close 等操作。请求记录包含 HTTP 状态、总耗时及三个组件的汇总。

`components.pospal/database/lfwin.elapsedMs` 为该组件阶段覆盖时间的并集；重叠的异步数据保存不重复加时。阶段数量另记为 count。各组件也可能与其他组件重叠，因此不要简单相加代替请求总耗时。无相应调用时 count=0，不能解读为该服务的真实耗时为零。

总耗时从服务端 API 路由处理开始，覆盖业务及响应前等待所有保存完成；不含手机到服务器网络、Nginx 排队、手机端配置请求、`wx.requestPayment` 系统窗口和用户输入密码时间。LFWin 耗时也不能进一步区分对方的分账、银行和微信内部处理。超时及数据库失败同样记录；业务异常原样继续处理。

## 查询

服务器目录 `/www/wwwroot/tgg_shop/dev/backend` 中执行：

```bash
node scripts/payment-timing-report.js --date 2026-12-04 --min-ms 1000
node scripts/payment-timing-report.js --pay-no PAY123 --json
node scripts/payment-timing-report.js --order-id TGG_123
node scripts/payment-timing-report.js --trace-id UUID
```

日期按北京时间筛选，默认显示最新 50 条，最多 200 条。支持 `--operation payment.initiate`、`--limit 100`。命令只读日志，不初始化业务数据库、不调用外部支付接口。

后台查询 API：`GET /api/admin/payment-timings`，需要 `ledger:read`；支持参数 date、payNo、orderId、traceId、operation、minMs、limit。结果包含 rows/matched/limit。新接口只读，未增加面向普通用户的入口。

## 存储

默认 `dev/backend/data/payment-timing-logs/requests.jsonl` 及 `.1/.2`，每个文件最多 2 MiB，总量约 6 MiB。`TGG_PAYMENT_TIMING_LOG_DIR` 可覆盖目录，服务账号必须可写。文件权限 600，目录默认 700。每个请求最多 256 个阶段，日志排队最多 256 条，超出时丢弃诊断以保护业务。

诊断异步写独立文件，不进入业务数据库和支付 metadata，不等待文件写入才响应。存储失败最多每分钟输出一次安全提示，不改变付款结果；进程突然退出、队列满或磁盘异常时可能缺少诊断。日志不保存手机号、OpenID、用户标识、IP、完整请求路径/参数、原始报文、签名、密钥和异常堆栈，仅保留经过服务端核验的订单/支付业务编号及白名单阶段字段。

部署后只记录新请求，历史没有采集的阶段耗时不能补录。本次为服务器修改，小程序无需为这项诊断重新发布。
