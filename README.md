# 借展藏品状态交接台

展出馆记录借展物件的入馆和撤展状态。任一必测部位的变化超出约定容差时，出借机构须先复核，实物才能归还。系统同时保存原始检查包、处理记录和已签发的馆际凭据，收件方可在离线环境查看并核对。

## 本地启动

需要 Node.js 22.15 或更新的 Node.js 22 版本。装好锁定依赖后执行 `npm test`，或执行 `npm run build && npm run demo` 体验完整流程。演示用虚构场馆和借展记录，在回环地址启动。

将双方约定的 32 字节校验密钥以十六进制形式赋给 `DESK_KEY`，只在受信任的场馆工作人员之间保存。`DESK_DATABASE` 默认为 `collection.sqlite`，`DESK_PORT` 默认为 8080。构建后用 `npm start -- serve` 启动，服务仅监听回环地址。机构和复核员标识由本地操作员登记并确认。

## 借展办理

1. 向 `POST /institutions` 发送 JSON，字段 `id` 和 `displayName` 分别填写机构标识和名称。
2. 在 `POST /instruments` 登记设备机构、仪器编号、校准有效期和值域。字段为 `id`、`institution`、`validFrom`、`validUntil`、`widthMax` 和 `moistureMax`。有效期含起点，排除终点。
3. 在 `POST /loans` 登记借展物件。字段为 `id`、`label`、`owner`、`host`、`createdAt`、`dueAt` 以及 `zones`。每条区域规则包括 `zone`、`metric`（`width` 或 `moisture`）和非负整数 `tolerance`。时间用 Unix 毫秒，宽度用微米，潮湿度用千分之一百分点。
4. 用 `application/octet-stream` 向 `POST /surveys` 上传检查包。每项必测区域和指标恰好出现一次。同一物件的返程检查按实际观察时间递增。原字节重投返回已有记录及该记录当前评价，同编号但字节不同的资料会被拒收。
5. 返程进入隔离时，通过 `POST /surveys/{id}/clearance` 记录出借馆检查员的处置。提供 `reviewer`、`institution`、`evidence` 和 `decidedAt`。决定只作用于最新一次受到隔离的检查，之后重新测量会重新判断。
6. 向 `POST /handoffs` 发送 `id`、`objectId`、`surveyId`、`from`、`to`、`issuedAt` 和 `seal`，收取二进制凭据。发件方是当前保管机构，收件方是出借机构，办理时间介于最后一次有效证据和借期截止之间。相同请求的重试返回相同字节。

`GET /loans/{id}` 显示保管方、检查记录及交接。`GET /loans` 可按阶段 `stage`、期限 `before` 筛选，并使用 `limit` 和排他的物件编号 `after` 翻页。`GET /loans/{id}/history` 可按事件序号查询。到 `/surveys/{id}/packet` 和 `/handoffs/{id}/receipt` 下载原始二进制凭据。

## 外运柜台凭据

同一次归还决定产生两类凭据：馆际交接回执（`/handoffs`，含各区域带符号差值与复核员，供馆内追查详细证据）和给外运柜台的**运输许可凭据**（transport permit，协议用途字节为 3，同样带信封校验和与 `DESK_KEY` 密钥校验码）。运输凭据只记录柜台核对所需的最小信息：

- 许可编号、关联的交接编号、物件编号与**物件名称**（与实物标签核对，防选错物件）；
- 发件/收件机构、返程检查编号与指纹、**封签编号**（与实物封签核对）、签发时间；
- 放行状态 `released` 与放行依据：`clear`（所有区域未超容差，无保全例外）或 `reviewed`（存在超差区域，保全例外已经出借馆复核关闭）；
- 每条必办区域/指标的**处置结论**：`within-tolerance`（容差内处置）或 `reviewed`（例外经复核关闭）。完整列出借展计划中的全部必办键，缺项或重复都会被拒绝。

凭据**不含**任何测量读数、差值、容差或复核说明文字；即使持有校验密钥，离线查验也只能看到处置范围与结论，无法还原受限读数。馆内仍可通过 `GET /surveys/{id}/review`（完整比较与处置理由）、`GET /surveys/{id}/packet`（原始检查包）和 `/handoffs/{id}/receipt`（交接回执）追查原来的详细证据；`GET /loans/{id}` 的 `transport` 字段给出运输许可编号。

办理方式：

1. 先按上文完成入馆、返程检查与（如需）`/surveys/{id}/clearance` 复核，并通过 `POST /handoffs` 完成归还交接。保全例外仍为 `hold` 时，交接与运输许可都会被拒绝（HTTP 409，信息含 `review blocks transport permit`）；例外关闭前不存在运输许可。
2. 向 `POST /transport-permits` 发送 JSON `{ "id": "PERMIT-1", "handoffId": "HANDOFF-1", "issuedAt": 520 }`，收取 `application/octet-stream` 运输凭据。`id` 为许可编号，`handoffId` 必须是已办理的交接；办理时间不得早于交接时间且不得晚于借期截止。相同请求重试返回相同字节；同一交接只签发一张许可。
3. 也支持直接按返程决定签发：`POST /transport-permits` 发送 `{ "id", "objectId", "seal", "issuedAt", "surveyId?" }`。此时服务端按最新返程检查与评价执行同一道例外关闭闸门；若该物件已有交接，许可会自动绑定到交接回执。另有同义路由 `POST /permits`、`POST /transport`、`POST /transport-receipts` 与 `POST /handoffs/{handoffId}/permit`。
4. 下载：`GET /transport-permits/{id}/permit`（同义路径 `/permits/{id}/permit`、`/transport-receipts/{id}/receipt`），或 `GET /handoffs/{handoffId}/permit` 取该交接绑定的许可。

运输许可在签发时嵌入其绑定交接回执的 SHA-256 与返程检查指纹；两类凭据可离线互验属于同一笔已办理归还。旧版本签发的交接回执（身份记录版本 1、无运输绑定字段）继续按原有权限通过 `verify` 与 `check-pair` 办理；数据库从 schema 版本 1 启动时自动迁移到版本 2（仅新增 `transport_permits` 表，不改动任何旧凭据）。

## 离线核验

使用 `npm start -- inspect-survey PACKET` 检查测量包并查看读数。`npm start -- verify RECEIPT` 用 `DESK_KEY` 核验已发交接。双方提供入馆和返程两份测量后，可运行 `npm start -- check-pair RECEIPT ARRIVAL RETURN` 检查两份资料是否支持回执里的比较，发现不一致时退出码为 2。回执通过指纹绑定返程包；单独提供的入馆包以交接方保存的原始资料为准。

运输岗在离线时段使用：

- `npm start -- verify-permit PERMIT`（别名 `verify-transport`、`verify-transport-receipt`）：校验截断、信封长度/校验和与密钥校验码，通过后打印许可的封签、物件、放行状态和全部区域处置结论。任何前缀截断、尾部多余字节（例如把一张旧凭据拼到当前文件后）、篡改或错误密钥都会以非零退出码拒绝。
- `npm start -- check-link PERMIT RECEIPT [RETURN_SURVEY]`（别名 `check-link` 的同义命令 `check-permit`、`check-transport`、`check-transport-link`、`verify-link`）：分别核验运输许可与馆内交接回执，再核对交接编号、物件、双方机构、封签、返程指纹、处置范围键集合，以及许可内嵌的**交接回执字节摘要**。选错物件、用旧交接/旧许可顶替、回执字节被替换或拼接都会列出问题并以退出码 2 结束；可选的返程包还会核对观察时间与区域覆盖。

典型错误对应：资料截断 → `truncated field` / `declared packet length does not match input` / 签名截断；选错物件 → 链接问题 `object`；旧凭据拼入或顶替 → 结构层 `unexpected trailing bytes`/`wrong purpose`，或链接层 `identity`/`binding` 问题。

## 包格式

包头使用小端序并包含用途（1 检查包、2 交接回执、3 运输许可）、记录数和正文大小，每条内层记录有独立长度。读取时检查总长度、校验值、各个字段的范围和正文剩余字节。检查包的摘要用于发现损坏，交接回执与运输许可另带带密钥的校验码；运输许可的内层记录只有身份记录与区域处置记录，不编码任何测量值。无法识别的版本或用途、非 UTF-8 文本、长度矛盾、重复测量/重复区域和尾部多余字节会被拒绝。协议定义和演示场景中可查询各字段的结构。
