# ADX Room Server

为兼容 CloudRooms v1 的客户端搭建联机房间和共享谱库。默认使用一台 Linux 服务器，可选接入自己的 Windows 电脑存放谱包。

[让 AI 搭建](skills/deploy-adx-room/SKILL.md) · [手动部署](deploy/README.md) · [电脑存谱](deploy/PC.md) · [联机协议](PROTOCOL.md) · [配套客户端构建工具](https://github.com/qewqer0/adx-room-clients)

## 用 Cloudflare 免费额度先玩一局

只需联机房间时，可以直接用 [Cloudflare 部署指南](cloudflare/README.md)。不需要先买云主机或域名。需要开通 R2 并使用私有 Standard 桶。跨境线路可能较慢，超额可能产生费用。要稳定提供账号、网页和完整谱库时，可以选择下方自建方案。

> 请按仓库的 cloudflare/README.md 帮我用 Cloudflare 免费额度部署独立房间。新建前核对项目和私有 R2 桶，用现有登录，不要向我索取令牌。先在本机测试和预演，遇到付款、权限或旧资源冲突先告诉我。最后给我两端要填的 HTTPS 根地址，并验证双人同房、传谱与退房。

两台服务器的房号相互独立。两位玩家选同一服务即可跨客户端联机。可选的电脑直连只按内容指纹提供单曲，支持电脑离线时由房主正常传谱。

## 让 AI 搭建

将下面这段话发给有终端操作能力的 AI，换成你自己的域名和 SSH 配置名称。也可以用支持 GitHub 子目录安装的工具安装 `skills/deploy-adx-room`。

> 请从 https://github.com/qewqer0/adx-room-server 获取服务端，阅读 skills/deploy-adx-room/SKILL.md。使用我的 SSH 别名 game-host 和域名 rooms.example.org 搭建房间与谱库。先检查端口和已有网站，保留现有服务。完成后验证 HTTPS 和两人 WebSocket 联机，告诉我客户端要填什么地址。

想把谱面存在电脑上，可以补一句「接入我 Windows 电脑的指定谱面文件夹，登录后自动启动，电脑离线时回退服务器」。仅需服务器时无需配置电脑。请使用现有 SSH 登录方式，避免将私钥、密码或管理员令牌粘贴到聊天中。

## 服务器预算

可参考[阿里云 ECS 99 计划](https://www.aliyun.com/activity/ecs/99program)。经济型 e 活动配置为 **99 元/年，2 核、2 GB 内存、3 Mbps 固定带宽、40 GB ESSD Entry 云盘**。官网标注新老用户同享、续费同价，锁价至 2029 年 3 月 31 日。购买资格、可选地域和续费条件以下单时官方规则为准。域名、扩容和可选 OSS 等开销另计。也可使用其他 Linux 主机。

3 Mbps 是整台服务器共享的出口带宽，理论上限约 375 KB/s。一个 10 MB 谱包单人下载至少约 27 秒。电脑存谱可节省云盘空间，默认下载仍经服务器转发，还会占用电脑上行。实际并发取决于谱包大小和网络状况。

## 功能和边界

| 模块 | 支持 |
| --- | --- |
| 房间 | 访客建房和加入、密码房、房主轮换、随机提名、放弃与撤回投票、同步开局和结算 |
| 谱库 | 等级筛选、封面缩略图、按谱面和音乐内容查重、授权上传下载 |
| 账号 | 可关闭注册、审批与权限管理。已登录用户可先提交谱面信息申请审核，每个账号最多 10 个待审核申请 |
| 存储 | 服务端本地存储，支持电脑优先入库和服务器回退。房间临时共享与正式谱库分开 |

客户端填写 `https://你的域名`。网页谱库为 `/library`，管理页为 `/library/admin`。默认注册账号待审批，管理员令牌只在自建服务器上生成。没有预置账号、谱包、APK 或生产凭据。

## 本地验证

使用 Node.js 24、npm 和 Python 3.11。Windows 下将 `python3` 换成 `python`。请在独立工作目录测试。

```sh
npm ci
npm run check
npm run build
npm test
python3 -B -m unittest discover -s tests -p 'test_*.py'
python3 -B tests/run_library_api.py
```

测试会启动临时回环服务，用合成谱包验证双端传输、权限和离线回退。安装步骤和数据备份见[部署手册](deploy/README.md)。请仅分享有权分发的内容。

## 许可

本项目的原创服务端代码、网页、部署工具和文档采用 [MIT + NO CLAUDE（MITNC-1.0）](LICENSE)。这份许可不向 Anthropic、其关联公司、代表它们行事的人员，以及由它们拥有、运营或控制并为它们利益运行的项目和系统授予使用权。具体范围见第 2 节。

第三方组件保留各自的许可，包括 [fflate 的 MIT 声明](library-fingerprint.mjs#L1)。本许可不涵盖游戏客户端、玩家上传的谱包、音乐或封面。
