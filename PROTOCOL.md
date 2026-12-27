# 云联机协议 v1

## WMC 查缺与分级存储

管理员通过 `GET /api/admin/library/wmc` 读取公开曲目索引与本服的比对结果。返回 `checked`（索引获取时间，Unix 秒）、`count`（已发布数量）及 `items`。每项的 `status` 为 `owned`、`missing`、`review` 或 `trash`。索引最多缓存 60 秒，失败或条目不完整时返回错误。检查只读取曲目信息。用户在原站完成下载和必要验证，上传时另按谱面与音乐的摘要查重。

谱库数据目录可选放置 `wmc-index.json` 以补充同名曲的版本和难度资料。只采用与现有公开编号、曲名、曲师三者相符的记录。无补充资料的新曲按名称和谱型初筛，有歧义的记录需人工核对。资料库不能替代 ZIP 内容校验。

谱库数据目录中 `r2-min-level` 文件内容为 `12` 时，所有难度均可识别且均低于 12 的谱包不再复制至 R2，也不出现在 Cloudflare 游客目录或其下载计划中。主服仍保留完整谱库和其余可用线路。未知等级保留。旧版客户端使用原有下载接口。该配置在谱库进程启动时读取，不会自行删除旧副本。

## 节省联机流量

客户端在 WebSocket 请求的顶层发送 `scoreDelta: 1` 即可启用。先接收一次完整的 `room`。游玩阶段，服务器可在回复或推送中用 `delta` 代替 `room`，保留原请求的 `id`。前三个值按顺序为 `round, snapshot, serverNow`，只有这三项时为心跳。单人成绩更新再依次带上以下字段。

```text
playerId, achievement, dxScore, maxDxScore, combo, maxCombo, critical, perfect,
great, good, miss, fast, late, progressMs, fc, ap
```

按同一个连接上的接收顺序，在上次状态的副本中只替换该玩家的 gameScore，以及 snapshot 和 serverNow。每次携带该玩家完整的当前成绩。重连时清空副本，缺少原状态、局号不符或玩家不存在时断开并重新同步。换曲、结算、成员变化、恢复连接和定期刷新使用完整状态。未选择此协议的客户端保持原样。

在支持上述协议的基础上，客户端可同时发送 `lobbyPulse: 1`。当同一连接已收到当前大厅的全量状态，且在线成员未变化时，未触发操作的大厅心跳也可只返回 `[round, snapshot, serverNow]`。保留原来的曲目、聊天、历史和成员数据。大厅不接受带成绩的增量。只声明 `scoreDelta` 的客户端仍接收完整大厅快照。

新版可将 `lobbyPulse` 设为 `2`，在大厅、抽选、加载、等待开局和结算阶段使用同样的三项心跳。只有同一连接已经收到本阶段、本局的完整状态，成员在线状态也没有变化时才可使用。客户端保留上次的 `phase`、`startAt` 和成员信息，仅更新快照序号和服务器时间。只有游玩阶段接受带成绩的增量。旧服务不认识该值时继续发送完整快照。

每 30 秒后的首条更新会刷新全量状态。准备、投票、聊天、进出房、加载完成和阶段切换都照常发送全量消息。游玩期间两端约每 650 毫秒合并发送一次变化的分数，完赛与放弃立即上报。

## 在线谱库下载

### Cloudflare 游客下载（可选）

仅当 Cloudflare 入口的 `GET /api/health` 返回 `guestLibrary=true` 时，游客可以打开 `/library`，免登录浏览已发布的统一谱库并下载。`GET /api/accounts/me` 同时返回 `guestLibrary=true`、`downloadRoute="cloudflare"`，未登录时 `account` 仍为空。主服的玩家权限不变。登录、注册、上传申请和直接上传仍执行原有检查，管理接口仅在主服开放。两服房间互相独立。

- 游客可使用 `GET /api/library/charts` 和目录的 `/revision`，以及指定谱面的 `/identity`、`/thumbnail`、`/transfer`、`/download`。用 `source=server` 选择统一谱库。仅下载凭证的回执允许匿名 POST。无需保存或发送账号令牌。
- 通过此入口获取 `route=auto&plan=2` 时只会拿到单条 Cloudflare 线路。按下文协议校验文件并提交回执。旧接口 `/download` 直接从私有 R2 桶取包。若下架、缺包、线路停用或连接中断，请刷新或稍后重试，禁止自动转到其他入口。新上传在复制完成前可能短暂缺包。
- 主服仍可按管理员排序选择 Cloudflare 分发，其他线路照原策略回退。Cloudflare 公开入口不使用这些备用线路。目录、摘要、缩略图和临时下载许可仍需主服在线。详情见 [Cloudflare 部署](cloudflare/README.md)。

### 可排序的下载计划

ADX Android r30、ADX iOS b6、Maj r36 和新版网页使用此流程。流程仅适用于正式谱库。房间谱包、联机状态同步和上传走各自的接口。

1. 先用下载账号请求 `GET /api/library/charts/{id}/transfer?source=server&route=auto&plan=2`。响应 `mode=ordered`、`version=2` 时，检查 `bytes`、`receipt` 和可用的 `sha256`。按 `routes` 数组顺序尝试，每条只试一次。跳过未知或重复项，不能自行补回缺少的线路。空数组表示当前没有适合该谱包的线路。
2. `mirror` 和 `cloudflare` 使用各自的 `url` 和 `grant`，仅向预先信任的 HTTPS 源的 `/api/library/archive` 发送纯文本 POST。`oss` 轮到时才向账号服务器申请 `GET /api/library/charts/{id}/transfer?source=server&route=oss&receipt={receipt}`。返回 `mode=miss` 就继续，否则检查回执编号、长度、摘要和允许的 OSS 源，再 GET 短期签名地址。所有第三方请求都禁止携带账号凭据、Cookie 和跟随跳转。
3. `gateway` 走账号服务器的 `GET /api/library/charts/{id}/download?source=server&receipt={receipt}`。所有线路均限制大小并校验 ZIP、字节数和下发的 SHA-256。账号鉴权被拒绝或用户取消时终止。不要记下临时下载链接或授权内容。
4. 用账号会话向 `POST /api/library/charts/download-receipt/{receipt}?route={mode}&result={result}&ms={ms}` 报告单次结果。`result` 为 `ok`、`missing`、`network`、`timeout` 或 `integrity`，耗时为 0 到 600000 的整数毫秒。每个回执每条线路只记一次失败，整次下载只记一次成功。回执失败不影响已校验好的文件。回执绑定账号、来源和谱包，在网关进程内最多保留 10 分钟。

### 管理员操作

下列接口使用主站的管理员令牌，不能用玩家的谱库会话调用。打开 `/library/admin` 即可操作。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /api/admin/download-routing` | 读取 `revision`、`autoSkip`、`updatedAt`、`serverNow` 和各线路的 `mode`、`enabled`、`configured`、`until`、`affected`、`lastOk`、`lastFailure`，时间单位为毫秒。 |
| `POST /api/admin/download-routing` | 提交读取时的 `revision`、布尔值 `autoSkip`、按顺序排列的 `routes`。四个对象各含 `mode` 和布尔值 `enabled`。必须保留一条已配置的线路，版本冲突返回 409。 |
| `POST /api/admin/download-routing/reset` | 传入只含 `mode` 的对象，清除该线路的自动暂避。手工开关和顺序保持原值。 |
| `GET /api/admin/dashboard?days=7` | 支持 1、7、30。按北京时间含今天。返回 `counters`、`trend`、`routes`、`top`、`members` 及 `routing`。小时和线路明细从 `deliverySince` 开始，`available=false` 代表没有记录。 |
| `GET /api/admin/statistics?view=charts` | `items` 和看板 `top` 的每首谱带 `levels`（难度位 1 至 7 的等级，可能为空）和可选的 `thumbnail`（相对管理路径）。相同等级在不同难度位仍分别显示。 |
| `GET /api/admin/statistics/charts/{number}/thumbnail` | 房间独有的统计缩略图。仅使用统计行提供的 `thumbnail`，前置 `/api/admin/` 并用管理员身份请求。正式谱会复用谱库缩略图。 |
| `GET /api/admin/library/charts` | `view=active`（默认）或 `trash`。`q` 匹配曲名、作者、文件名、ID，`level` 过滤等级。`offset` 从 0 开始，`limit` 默认 20，最大 100。返回 `counts`（两区未筛选总数）、`total`（匹配数）、`items`、`view`、`offset`、`limit` 和 `scanning`。 |
| `GET /api/admin/library/charts/{id}/thumbnail` | 管理员可查看两区的缩略图。玩家接口只返回已发布的谱面。 |
| `PATCH /api/admin/library/charts/{id}` | JSON 传 `action`（`trash` 移入回收站或 `restore` 恢复）和该行 `revision`。成功返回 `id`、`copies`、`removedAt`（Unix 毫秒或 null）。参数错误 400，不存在 404，状态冲突或源文件暂不可用 409。请重新加载并核对后再操作。 |
| `GET /api/admin/library/duplicates?chartSha256={chart}&musicSha256={music}` | 比较谱面和音乐各自的 SHA-256。已有谱返回 `chart`，未命中为空值。回收站命中时另有 `inTrash=true`，请恢复原记录。 |
| `POST /api/admin/library/charts` | 以 `application/zip` 发送单曲 ZIP 和正确的 Content-Length，最大 24 MiB。主库重新校验和去重。201 为新发布，200 且 `reused=true` 为已有内容，回收站中重复的内容返回 409。 |

列表按谱面与音乐两个摘要分组。`copies` 是主库中同组的记录数，不含远端镜像。`revision` 为空时需等索引完成。删除和恢复会同时影响同组记录，保留文件、远端副本和历史统计。删除后不能新申请下载，通过后台恢复才可重新发布。已签发的短期链接可能继续有效至过期，已收进房间或保存到本地的谱面不会被撤回。

管理网页支持整目录拖放。浏览器逐首查重后，仅将同一目录内的 `maidata.txt`、一份 `track` 音乐和可选的 `bg` 或 `cover` 背景图打包。图片按比例缩到最长边不超过 1280 像素，保留透明通道。音乐和谱面内容保持不变。直接选择 ZIP 会上传原包。

故障自动跳过默认开启。首次失败暂避该账号，90 秒内连续 3 个不同账号失败会让该线路全局暂避 90 秒。成功、手工清除或超时可恢复。单曲缺包只计缺包。所有可用线路都在暂避时允许试探已启用的线路。策略保存在账号数据库中，临时故障状态随网关重启清除。已经签发的第三方短期链接在过期前可能仍可用。

### 旧版兼容

新客户端收到旧式响应时使用以下流程。未申请 `plan=2` 的客户端仍接收旧式响应，可能采用固定顺序。手动关闭原站会使只支持原站的客户端无法下载。建议保留原站作为最后一条线路。

1. 使用有下载权限的会话获取 `GET /api/library/charts/{id}/transfer?source=server&route=auto`。返回 `mode=routes` 时，按顺序尝试配置的镜像和 Cloudflare。两者共享同一份 ZIP 的 `bytes`、`sha256` 和 `receipt`。镜像与 Cloudflare 只接收各自的短期票据。
2. 仅向预先信任的 HTTPS 站点的 `/api/library/archive` 发送 POST。正文为该线路的 `grant` 纯文本。禁止携带账号、会话、Cookie 或跟随重定向。校验完整长度和 SHA-256，失败时丢弃文件。不要记录票据或临时链接。
3. 两条线路均不可用时，不带 `route` 再请求一次 transfer。若返回 `mode=oss`，用其短期签名地址下载。OSS 没有缓存或下载失败时，再使用原有带认证的 `/download`。旧服务首次返回 oss 或 proxy 时直接走相应流程。账号接口拒绝或玩家主动取消时应立即停止。
4. 直连文件校验成功后只回执一次。带账号认证向 `POST /api/library/charts/download-receipt/{receipt}?route=mirror` 或 `?route=cloudflare` 发送空对象，OSS 沿用无线路参数的回执。回执失败也无需重下。后台的 routes 分镜像、Cloudflare、OSS、原站四类，计入同一份下载总数。房间文件仍按房间独立授权与计数。

## 基础接口

HTTPS 响应和 WebSocket 使用 JSON。跨网域名使用公网受信 TLS。无权访问时返回 `401` 或 `403`，冲突为 `409`，额度或速率达到限制为 `429`。错误响应含 `error`。没有跨站重定向。

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/health` | 版本与状态 |
| GET | `/api/rooms` | 可加入的公开房间，含 `transport: "websocket"` 和房型能力 `roomTypes: true` |
| POST | `/api/create` | `{name,password?,roomControls?,roomType?,randomSelection?}`，返回 `{room,token}` |
| POST | `/api/join` | `{code,name,password?,roomControls?,randomSelection?}`，返回 `{room,token}` |
| GET | `/api/room/{code}` | 授权成员的状态，含服务端毫秒时间 |
| POST | `/api/room/{code}/check` | 房主提交 `{chartHash,difficulty}`。命中房间缓存或谱库中的完整内容指纹时选择该谱包，否则返回 `{exists:false}` |
| POST | `/api/room/{code}/upload` | 房主上传 ZIP。必须带 Content-Length、X-Chart-Package、X-Chart-Content、X-Chart-Difficulty |
| GET | `/api/room/{code}/package` | 下载当前选择。必须带 X-Chart-Package |
| GET | `/api/room/{code}/cover` | 下载当前封面。必须带 X-Chart-Package |
| POST | `/api/room/{code}/leave` | 退出房间，有助于设备切换或应用退出 |
| GET/Upgrade | `/ws/rooms/{code}` | 长连接，成员凭证放在请求头 |

除健康、列表、建房、加房外，每个访问都用 `X-Player`。房间号是发现标识，成员凭证和玩家 ID 独立随机生成。路由只向对应房间 Durable Object 转发，R2 桶保持私有。

### 实时消息

客户端发送 `{"id":12,"action":"ready","body":{"chartId":"<packageHash>:1","ready":true}}`。服务端回 `{"id":12,"room":{…}}` 或 `{"id":12,"status":409,"error":"…"}`。其他成员接收无 `id` 的 `{"room":{…}}`。完整快照中 `snapshot` 可丢弃乱序的旧状态，`you` 标记当前成员，`host` 为游戏内部玩家 ID。Ping 的响应带 `serverNow`，客户端用单调时钟记录往返中点并择优更新偏移。

| action | body |
| --- | --- |
| `ping` | 空，返回当前状态与服务端时间 |
| `ready` | `chartId`、`ready` |
| `start` | 房主给出 `chartId`。全体房间成员在线并就绪后才可开始 |
| `nominate` | 随机房玩家提交 `chartHash`、`title` 和一基 `difficulty`，可附带 `thumbnail`。同一玩家再次提交会替换自己的提名。`{ "vote": "pass" }` 表示弃票，`{ "vote": "undo" }` 表示撤销弃票 |
| `draw` | 全体房间成员在线并完成提名或弃票，且至少有一个候选谱面时，随机房房主可发起抽签，body 为空 |
| `loaded` | 参赛成员上报 `round`、`chartId`、`leadInMs` |
| `score` | 参赛成员上报 `round`、`sequence`、`status`、`gameScore` |
| `again` | 本人完成后的 `round`，重复确认同一份历史结算可成功 |
| `transferHost` | 大厅中的房主给出在线成员的 `playerId` |
| `hostPolicy` | 大厅中的房主给出 `policy`，取 `fixed`、`winner` 或 `rotation` |
| `chat` | 当前房间成员发送 `text` |
| `kick` | 房主在准备时给出 `playerId` |
| `finish` | 房主提前结束 |
| `leave` | 离开，通常使用 HTTP 离开以便立即关闭连接 |

客户端通过建房或加房的 `roomControls: true` 请求新版房间行为。支持这些操作的服务端在快照中发送 `roomControls: true`，协议版本继续使用 `1`。

新版客户端看到的房间阶段为 `lobby → loading → scheduled → playing → lobby`。发起开局时锁定全体已就绪的房间成员，快照的 `players[].inRound` 表明成员是否参加当前对局。参赛成员都加载后，`startAt` 取服务器时间加最大客户端预备时长和 3 秒缓冲。音频首帧和谱面位置在各设备上调度。游戏中断线宽限 45 秒，超过宽限或主动退出记 DNF。连接重建时复用短期会话并重发可接受的最新分数。高频成绩快照通过连接附件保留序号和成绩，最后结果和房间转换写入 SQLite。

参赛成员全部完成或记为 DNF 后，服务端保存最新一轮的 `lastResult: {round,song,players,roundError?}` 并立即开放大厅，后续准备和选曲独立于各客户端的结算页。快照中的 `history` 保存本房间最近 10 局正常结算的结果，最新一局排在前面。老客户端在确认前可看到旧式 `results` 状态，下一局开始后收到新的房间状态。

`hostPolicy` 默认是 `fixed`。成功结算后，`winner` 按达成率、DX 分和入房顺序选出仍在线的完赛玩家，`rotation` 按入房顺序把房主移交给下一个在线成员。快照中的 `chat` 保留房间最近 64 条消息，每条含 `id`、`name`、`text`、`at`（服务端时间，毫秒），正文最多 240 个 UTF-16 代码单元。新版服务还发送 `playerId`，用于标记发件人的成员行，即使昵称相同也能区分。早先的消息可能省略这个字段。房间销毁时清除聊天记录。

`gameScore` 字段保持原生 `achievement, combo, maxCombo, critical, perfect, great, good, miss, fast, late, dxScore, maxDxScore`，并包含 `fc, ap, progressMs`。服务端通过连接身份关联玩家，通过当前 `round` 和 `sequence` 排除旧局和重复消息。分数是客户端上报数据。

房主尚未共享谱面时，快照中的 `chartId` 为空字符串，省略 `song`。客户端也接受旧服务端的 `song: null`。共享谱面的 `song.identity` 由 `maidata.txt` 和音乐文件的 SHA-256 以冒号连接，客户端可用它匹配已有本地谱面。

### 房间类型和随机选谱

建房可指定 `roomType` 为 `fixed`、`rotation`、`winner` 或 `random`。前三种对应房主交接策略，公开房间列表也包含 `roomType`。随机房要求客户端在建房和加房时声明 `randomSelection: true`。快照的 `nominations` 记录提名或弃票。弃票项为 `{playerId,abstained:true}`，提名项可包含最多 4800 字符的 Base64 缩略图。抽签会增加轮次，锁定本轮成员和候选谱面，并广播 `draw: {candidates,winnerId,revealAt}`。弃票玩家也参加本轮游玩。客户端按服务端的 `revealAt` 播放约 3.5 秒的选谱动画。

中签玩家用 `/check` 提交 `{chartHash,difficulty,round}`。未命中才用 `/upload` 上传 ZIP，并额外带上 `X-Draw-Round`。服务端必须验证提交者、轮次、内容哈希和难度。动画结束且谱包可用后进入 `loading`，玩家通过 `loaded` 确认后自动倒数。上传或加载超时会结束失败的准备流程或跳过未加载的成员。本轮进行期间选谱保持锁定，结算后进入下一轮提名。

### 谱包与去重

谱包固定白名单为根目录 `maidata.txt`、一份 `track.*`、可选 `bg.jpg` 或 `bg.png`。难度用一基索引。资源清单由各个文件的 `文件名 + TAB + 解压字节数 + TAB + 小写 SHA-256 + LF` 组成，以文件名字典序拼接 UTF-8 文本。其 SHA-256 为 ChartHash，实际 ZIP 的 SHA-256 为 PackageHash。客户端用 ChartHash 复用本地缓存，用两种哈希检查新下载。R2 内部以随机存储键保存谱包和封面，只有当前房间关联的谱包才可读取。
