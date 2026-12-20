# 用 Cloudflare 开联机房间

## 可选的游客谱库

默认关闭。启用后，**任何知道入口地址的人都可以浏览和下载已发布的谱面**。请先确认允许公开分发。游客可以在浏览器打开 `/library`。旧版应用若在本机要求登录，可先使用浏览器。

1. 按下文配置独立私有 `LIBRARY_ZIPS` 桶、统一主库、分发密钥及固定的主服来源。谱包放入私有桶即可，切勿公开桶。先更新主服及启用中的连接器（含 `paths.mjs` 和 `link-agent.mjs`），再更新 Worker。
2. 在自己的 Worker 配置 `vars` 中设置 `"PUBLIC_R2_LIBRARY": "1"`，发布 Worker。`/api/health` 应包含 `guestLibrary=true`。需要关闭时设为 `"0"` 再发布。
3. 通过浏览器无痕窗口核对目录、全部难度和下载。检查主服无登录仍需授权、未登录不能上传、管理页不能从备用入口访问。下架后两边都不能再申请新下载，旧短期票据到期后失效。

此入口的谱包只从 R2 读取，包括已登录玩家和旧版直下载请求。若缺包、通道停用或服务异常，界面提示稍后重试，不会通过 OSS、镜像或云服务器中转 ZIP。目录、缩略图、短期授权和统计仍依赖主服。备用联机房间与主服分开，房间临时谱包不进入公开谱库。保持对 Worker 请求、R2 请求和存储用量的监测。

## 可选的独立谱库存储

先把要保留的谱包导入主谱库并核对音乐、谱面两份摘要。再开启主服的 `ADX_UNIFIED_LIBRARY=1` 和 Worker 的 `PREFER_SERVER_LIBRARY=1`。这样新上传会写入主服，电脑离线也可以查歌。原先只在外部谱库里的文件要先迁过去，开关本身不搬文件。

如果要从 Cloudflare 分发，给 Worker 单独绑定私有的 `LIBRARY_ZIPS` 桶。请勿复用带过期清理规则的房间桶。把每个原始单曲 ZIP 存为 `library/v1/{ZIP 的 SHA-256 小写十六进制}.zip`。主服的 `ADX_LIBRARY_DELIVERY_ORIGIN` 填该 Worker 或其 Pages 入口的 HTTPS 源。单独生成 32 随机字节，转为 64 个小写十六进制字符，分别设置到主服的 `ADX_LIBRARY_DELIVERY_KEY` 与 Worker 的 `LIBRARY_DELIVERY_KEY` 私密配置。不要写进代码、客户端或仓库。

主服会在后台将通过校验的新增上传依次复制到私有桶，失败时重试。若只计划手动同步，设 `ADX_LIBRARY_REPLICATE_UPLOADS=0`。首次导入的静态文件需要单独复制。额外镜像是可选项，需独立的 Ed25519 验签服务和受信任的 HTTPS 证书。无需镜像时保持镜像地址和签名密钥为空。按需检查私有桶的存储和请求用量，定期核实过期策略与费用。

适合先和三五个朋友试用。电脑可以关机，双方用同一个 HTTPS 地址就能建房、传谱、打歌和结算。跨境网络下首传、收谱或进房可能慢一些。先用小谱测试，长期多人玩可改用云服务器。

## 先分清房间和谱库

朋友在 ADX 和 MajdataPlay 里选同一个服务，就能进同一间房。不同服务各有自己的房号、玩家、聊天、投票和对局。同一 Worker 的 Pages 入口和原 Worker 地址是同一服务。即使两台服务器共用谱库，房间仍然分开。

## 开始前

- 准备 Cloudflare 账号、Node.js 24 和这个仓库的完整源码。以下命令在仓库根目录运行。使用 [Workers 免费档](https://developers.cloudflare.com/workers/platform/pricing/) 和 [SQLite Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)。
- 在 [R2 控制台](https://dash.cloudflare.com/) 开通 R2，创建私有 Standard 桶 `adx-room-charts`。保持公开访问关闭。若系统要求绑定付款方式，由账号本人阅读价格后决定。请勿把客户端文件、账号密码或个人谱库上传到桶里。
- 在桶的 Settings 中为所有对象设 3 天后删除的生命周期规则，兜底清理意外中断的上传。应用默认只保留房间谱包 24 小时。只使用这个项目专用的空桶。
- [R2 Standard 免费额度](https://developers.cloudflare.com/r2/pricing/)目前包括每月 10 GB-month 存储、100 万次 A 类和 1000 万次 B 类操作。Worker 免费档每天 10 万请求，每次 CPU 时间为 10 毫秒。免费额度按账号共享。用量超限可能使请求失败或产生费用，特别是 R2。开通用量提醒，先小规模试用。

## 发布房间

在 Windows 的 PowerShell 中运行以下命令。登录时只在浏览器里授权，勿把令牌发给助手。

```powershell
npm.cmd ci
npx.cmd --yes wrangler@4.171.0 login
npx.cmd --yes wrangler@4.171.0 whoami
npm.cmd run check
node node_modules/typescript/bin/tsc -p cloudflare/tsconfig.json
node --test cloudflare/worker.test.mjs
npx.cmd --yes wrangler@4.171.0 deploy --config cloudflare/wrangler.jsonc --dry-run
npx.cmd --yes wrangler@4.171.0 deploy --config cloudflare/wrangler.jsonc
```

记下最后打印的固定 HTTPS 地址。浏览器打开这个地址后加 `/api/health`，应看到 `ok` 和 `roomTypes` 为 true。用 `/api/rooms` 检查房间列表。两人把原地址填进联机设置，不加 API 路径。一个人用游客新建，另一个选同一服务输入四位房号。先传一首小歌，等对方收完再准备。测试随机房时，两人各提名或一人放弃投票。

默认提供独立的房间、聊天、传谱、随机抽选、放弃与撤回投票、排名和结算。没有配置扩展时 `library` 和 `lookup` 为 false 是正常的。游戏传谱不需要谱库账号。不同部署间不共享房号。客户端里内置的其他服务器也不会自动指向你刚创建的服务。

## 用 Pages 增加一个入口

如果朋友所在网络打不开 Workers 默认域名，可以再加 [Pages 服务绑定](https://developers.cloudflare.com/pages/functions/bindings/#service-bindings)。改成自己的唯一项目名时，同时修改下面两行命令和 `cloudflare/pages/wrangler.jsonc` 的 name。该配置里的 service 必须与房间 Worker 名称一致。

```powershell
Set-Location cloudflare/pages
npx.cmd --yes wrangler@4.171.0 pages project create adx-room-gateway --production-branch main
npx.cmd --yes wrangler@4.171.0 pages deploy public --project-name adx-room-gateway --branch main
Set-Location ../..
```

使用生产域名，避免分享每次部署都会变化的预览链接。用相同方法检查 `/api/health` 和 `/api/rooms`。Pages 与 Worker 使用同一批房间，Pages Functions 也会消耗请求额度。仅更新房间逻辑时部署 Worker 即可。

## 可选方案一　电脑直接给房间供谱

已经建好房间，只想让选曲命中电脑的朋友用这一节。无需开阿里云或开放电脑端口。这条连接不提供浏览、注册、上传和管理功能。授权的选曲者提交曲目内容指纹，Worker 先查临时房间缓存，只在未命中时把该指纹发送给存储电脑。电脑仅从已索引谱库查找同一份谱。匹配后会临时存到私有 R2，并允许同房玩家收谱。电脑离线、网络慢或没有匹配时，房主继续使用原本的传谱功能。

1. 只选择有权在房间中分享的谱包。电脑已运行本项目的 `library.py` 时，在其 Python 环境里安装 `websocket-client`。使用当前仓库版本，连同 `cloudflare` 文件夹一起保留。在 Windows 上可以运行 `python -m pip install websocket-client==1.8.0`。
2. 用密码管理器生成独立的 32 字节随机数，格式为 64 个小写十六进制字符。使用 `npx.cmd --yes wrangler@4.171.0 secret put PC_LINK_KEY --config cloudflare/wrangler.jsonc`，在隐藏提示里填入。不要复用存储密钥或房间账号。
3. 在电脑 `--secret-file` 所指文件的同一私有目录下，创建仅本人可读的 `chart-match.json`。把下面两个占位符改为自己 Worker 或 Pages 的 HTTPS 根地址与刚生成的专用密钥。不要把配置放进工作区公开文件夹、Git 或群文件。

```json
{"peer":"https://rooms.example.org","key":"替换成独立随机值"}
```

4. 已接入 Windows 电脑谱库时，在没有上传和下载时重启原有谱库进程。全新安装时先创建私有目录 `.local`，另在 `.local/pc.env` 内填 `ADX_STORAGE_SECRET=独立的另一串64位小写十六进制随机值`。把 `chart-match.json` 也放在 `.local` 下，再从仓库根目录运行以下命令，替换自己的谱包目录。只需让这一个进程保持运行。

```powershell
python -B library.py --port 18766 --root "D:\MyCharts" --data ".local/catalog" --secret-file ".local/pc.env"
```

5. 等待首次索引，在同目录 `chart-match.status` 查看最近状态。选一首电脑也有的谱，在新的私密测试房进行传谱。确认另一位玩家收到并能选择相同难度。如果已命中云缓存，电脑计数不会增加。需要停用时，移走本地 `chart-match.json` 后重启谱库，并移除 Worker 的 `PC_LINK_KEY`。不要删桶或谱面目录。

## 可选方案二　共用账号和谱库网页

拥有另一台完整的 HTTPS 谱库服务时，可以把该服务作为账号和曲目来源。希望在网页浏览电脑谱面时，先按 [电脑存储说明](../deploy/PC.md) 在已有的自建服务接入电脑，确保已授权账号能从该服务的谱库读取电脑来源。电脑必须开机、目录可读、谱库程序与隧道均在线。不要把个人磁盘、管理入口或本地端口直接开放到公网。

1. 在可信的自建服务开启 HTTPS 后，运行 `npx.cmd --yes wrangler@4.171.0 secret put LIBRARY_ORIGIN --config cloudflare/wrangler.jsonc`。按提示粘贴该服务的 HTTPS 根地址，不带路径、参数或口令。只使用你自己管理的服务，因为谱库注册和登录请求会交给它处理。
2. 再检查健康页。此时 `library` 应为 true。通过 `/library` 登录已授权账号，选择电脑来源，核对目录、封面和下载。Cloudflare 不转发管理接口。两端共享谱库账号权限，登录状态按服务地址分别保存。电脑离线时仍可读云端来源，上传沿用自建服务的后备规则。
3. 如需房间选曲自动命中电脑谱面，在本地用密码管理器生成独立的 32 字节随机密钥，格式为 64 个小写十六进制字符。将它仅作为自建服务的 `ADX_ROOM_READ_KEY` 环境变量，重启该服务。用 `npx.cmd --yes wrangler@4.171.0 secret put ROOM_READ_KEY --config cloudflare/wrangler.jsonc` 为 Worker 配置相同值。不要复用管理令牌、账号密码、储存密钥、SSH 凭据或签名密钥。不要把它写入客户端、群文件和 Git。
4. 房间先检查发谱资格和缓存，再按内容指纹查找自建服务或电脑的同一份谱面。找到后校验 ZIP、内容和难度，成功才放入临时房间缓存。未命中或超时就让房主正常传谱。自动命中允许同房玩家收取该首歌，请只接入有权在房间分享的谱库。共享谱库会用到自建服务带宽，纯房间模式不需要自建服务。

如果同时启用方案一，逐曲匹配优先走电脑直连。账号浏览、上传和正常的谱库下载继续走自建服务的权限校验。两个服务的房间不会相通。

### 只有公网 IP 或 HTTPS 回源不稳定时

如果 Worker 到谱库的直连出现错误，可以在自己的谱库服务器运行配套出站连接。电脑单曲匹配继续使用独立的凭据。没有完整账号服务时无需这一节。

- 保留 `LIBRARY_ORIGIN` 和 HTTPS 证书验证。生成第三把独立的 32 字节随机密钥。用 `npx.cmd --yes wrangler@4.171.0 secret put LIBRARY_LINK_KEY --config cloudflare/wrangler.jsonc` 保存到 Worker。让服务端的 `ADX_LINK_KEY` 等于它。
- 在服务器上创建私有的环境文件，设置 `ADX_LINK_EDGE` 为 Worker 或 Pages 的 HTTPS 根地址，`ADX_LINK_LIBRARY` 为自己的 HTTPS 谱库根地址，`ADX_LINK_KEY` 为连接密钥。若希望服务端按指纹供谱，同时设置已有的 `ADX_ROOM_READ_KEY`。两端都只用自己的受信任地址。
- 从已安装依赖的服务端仓库根目录启动 `node --env-file=.local/link.env cloudflare/link-agent.mjs`，环境文件路径按实际情况替换。正式使用时交给系统服务管理。它只主动连固定的 WSS 地址，验证 HTTPS 证书，不开新端口。支持指定的账号与谱库接口，不接收任意网址、房间请求或管理操作。
- 验证浏览器能打开 `/library`。未开启游客谱库时，未登录请求 `/api/library/charts` 应返回 401。登录自己的已授权账号再核对来源、封面和实际下载。链接不可用时检查两边的地址、证书有效期和密钥配置。不要关闭证书校验。需要停用时先确认 HTTPS 回源可用，移除 Worker 的 `LIBRARY_LINK_KEY` 后停用专用进程。

## 共用注册限制和联机统计

仅在接入自建谱库后需要。纯房间服无需这些设置。账号审批、统计和管理令牌仍只在自建服务处理。连接器与 Worker 要同步更新，特别是连接器旁的 `paths.mjs`。

在密码管理器中生成两份互不相同的 32 字节随机值，分别保存为 64 位小写十六进制字符串。按下表放入 Worker 的 Secrets 和自建网关的私有环境文件，重启网关让配置生效。不要复用已有密钥，不要把值放在客户端或 Git。

| Worker Secret | 网关环境变量 | 用途 |
| --- | --- | --- |
| `REGISTRATION_FORWARD_KEY` | `ADX_REGISTRATION_FORWARD_KEY` | 验证来自边缘的注册 IP、时间和请求正文。两个入口共同执行每个 IP 滚动 24 小时最多成功注册 5 个账号的规则 |
| `ROOM_STATS_KEY` | `ADX_ROOM_STATS_KEY` | 验证发包和完赛事件，在自建服务的管理页查看汇总 |

注册入口必须能读取来自平台的真实访问地址。缺少注册转发设置时请让玩家在主服注册，不影响已有账号登录。统计可单独关闭。联机统计按本次进房的成员区分，不发送聊天、密码、谱库令牌或玩家 IP。昵称合计可能包含同名玩家。

## 维护和回退

升级前先核对房间已空闲、当前版本号和绑定名称。保留原 Durable Objects 类名、迁移标签、Worker 名和 R2 桶，不要删桶重建。用 `npx.cmd --yes wrangler@4.171.0 deployments list --config cloudflare/wrangler.jsonc` 查看版本。出现异常时在 Cloudflare 控制台选择最近验证可用的 Worker 版本回滚。若更改过 Pages 路由，也单独检查 Pages 版本。回滚前核对所需绑定是否仍存在。
