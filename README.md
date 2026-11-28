# 共享观测台的接管与课程成果归属

一套 Node.js 联课服务，把学校课程系统与馆里的本地控台接到同一台远程观测仪器上：
白天学校小组上课、晚上馆内讲解，通过**控制代次（generation）**保证同一时刻只有一方能操作，
并让曝光成果的归属在控台受理时就固化，不随接管或换师而漂移。

本地资料使用合成业务编号和样例值，全部依赖仅为 Node.js 22 标准库。

## 核心规则

- **代次是唯一控制权凭据**：`POST /desk/control` 的 202 只表示控台受理，必须轮询 operation 到
  `state:"applied"`（`current` 已安装、`retired` 已退出）才开放新远程控制；曝光携带的 `ticket` 即控台代次。
- **相撞课程不能同时持权**：报名时时间窗相交会互相标记 `conflicts`，但登记不拦截；设备代次未退出前，
  后到课程的控制申请返回 `CONFLICT`。
- **馆方临时接管**：馆员调用接管接口，服务侧**立即冻结远程新操作**（不依赖网络），再向控台申请本地代次。
  学校此前已提交的曝光结果仍会继续回流。
- **断网 fail-closed**：控台不可达时，服务不会把任何动作送给无法确认代次的设备，返回 `CONSOLE_UNREACHABLE`；
  预约仍显示原承诺，并通过通知提醒「控台状态待确认」。
- **曝光归属固化**：以成像事件流里 `accepted` 时刻的身份和代次判定归属；图像可能晚到、重复或先于受理出现，
  事件按信封哈希与 `ref` 幂等归并。
- **额度**：未决曝光冻结额度，终态才结算；因 `local-takeover` 被明确拒绝的曝光补还额度，
  控台未给终态前不会把那一份提前转给下个会话。
- **换老师**：必须由学校授权（登记在册的委托）并通知课程方；未用权限随换人转交，新远程控制需控台确认新代次，
  已提交曝光归属不变。
- **公开演示授权**：学校可从本组成果选片段授权给馆方，片段带 HMAC 来源凭证；撤回后演示入口立即 410，
  但小组在课程记录里仍能看到原始结果。

## 目录结构

```
src/
  server.mjs              HTTP 入口与后台代次对账
  app.mjs                 服务装配与馆站种子
  store.mjs               内存存储（预约/授权/曝光/片段/通知）
  clock.mjs               可注入时钟
  config.mjs              环境变量配置
  console-client.mjs      本地控台/成像对接方 HTTP 适配器
  errors.mjs              统一错误模型（HTTP 状态码 + 稳定错误码）
  services/
    booking.mjs           报名、冲突标记、额度视图、关单
    control.mjs           控制代次申请/轮询/接管/释放/fail-closed
    exposure.mjs          曝光提交、事件回放、归属与额度结算
    teacher.mjs           学校授权的临时换师
    clip.mjs              公开片段授权、HMAC 核验与撤回
  http/                   路由（学校侧、馆方侧、成像事件回放入口）
sim/
  partner.mjs             既有：按 fixtures/partner-http.json 重放的对接方
  fake-console.mjs        新增：有状态假控台（代次转换/断网/409 注入）
scripts/replay-feed.mjs   把 exposure-feed.json 回放到运行中的服务
test/                     node:test 端到端与协议测试
```

## 本地运行

```bash
npm test                 # 18 个测试：领域规则 + 对接方协议 + 断网/接管/回放
npm run start:partner    # 启动回放对接方，默认 http://127.0.0.1:4100
CONSOLE_URL=http://127.0.0.1:4100 npm start
                         # 启动联课服务，默认 http://127.0.0.1:4200
npm run replay:feed      # 回放 fixtures/exposure-feed.json 到联课服务
```

环境变量：`PORT`、`CONSOLE_URL`、`STATION`、`INGEST_SECRET`、`HMAC_SECRET`、
`POLL_INTERVAL_MS`、`SEED_GENERATION`。

## HTTP 接口摘要

身份通过请求头表达（联调明文，生产应换签名令牌）：
`x-role`（`school-admin` / `school` / `operator`）、`x-school`、`x-group`、`x-teacher`、`x-operator`。
成像事件入口改用 `x-ingest-secret` 鉴权。

| 方向 | 方法与路径 | 说明 |
| --- | --- | --- |
| 学校 | `POST /v1/bookings` | 报名：窗口、小组、老师、仪器、模式、额度 |
| 学校 | `GET  /v1/bookings/:id` | 预约详情（含冲突标记与额度视图） |
| 学校 | `POST /v1/bookings/:id/teacher-switch` | 学校授权的临时换师 |
| 老师 | `POST /v1/bookings/:id/control` | 申请远程控制代次 |
| 老师 | `GET  /v1/grants/:grantId` | 轮询授权状态（waiting → applied） |
| 老师 | `POST /v1/bookings/:id/exposures` | 提交曝光（控台 queued 受理） |
| 老师 | `GET  /v1/bookings/:id/exposures` | 本组每次提交、剩余额度、原始成果 |
| 学校 | `POST /v1/bookings/:id/clips` / `POST /v1/clips/:id/revoke` | 授权/撤回公开片段 |
| 馆方 | `POST /v1/instruments/:id/takeover` | 临时接管（先冻结远程） |
| 馆方 | `POST /v1/instruments/:id/release` | 释放回远程可申请状态 |
| 馆方 | `GET  /v1/museum/demo/:clipId?token=` | 公开演示取片段（撤回后 410） |
| 馆方 | `GET  /v1/museum/demo/:clipId/verify?token=` | 核验来源与授权 |
| 馆方 | `POST /v1/admin/reconcile` | 立即推进一次代次对账 |
| 成像 | `POST /v1/ingest/exposure-events` | 事件信封回放（单条或数组） |
| 双方 | `GET  /v1/notifications` | 接管、换人、曝光终态等通知 |

## 对接方协议（与 fixtures/partner-http.json 一致）

- `POST /desk/control`：入参 `{station, instrument, prior, holder}`，202 回 `{operation, confirmed:false}`；
  代次前提不符回 409。
- `GET /desk/control/:operation`：先回 `{current, state:"waiting"}`，控台安装后回
  `{current, retired, holder, state:"applied"}`。
- `POST /desk/exposure`：入参 `{station, instrument, ticket, mode, group, ref}`，202 回 `{ref, phase:"queued"}`；
  受理与数据归属以成像事件流为准。

## 业务资料

- `fixtures/classes.json`：两所学校的课程安排及名册（窗口在 2026-12-05，存在 20 分钟相撞）。
- `fixtures/desk.json`：馆站人员、仪器模式、已登记的 T4→T5 换人委托。
- `fixtures/exposure-feed.json`：成像服务回放信封（含先到图像、受理、接管拒绝、重复图像）。
- `fixtures/partner-http.json`：对接方路径与回执字段契约。
