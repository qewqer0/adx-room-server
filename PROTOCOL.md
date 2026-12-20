# 云联机协议 v1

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
