# 可选的 Windows 电脑谱库

只要 Cloudflare 房间从电脑按指纹取单曲时，参见[电脑直接供谱](../cloudflare/README.md)。下面的 SSH 方案用于完整自建谱库。

适用于自有电脑和已搭好的服务器。Windows 本机运行 `library.py`，通过出站 SSH 反向转发把电脑的 `127.0.0.1:18766` 映射到服务器同一回环端口。公网只访问网关，电脑无需公网地址或路由器端口映射。

- 使用专门的谱面目录。支持单曲 ZIP 以及一个整包 ZIP 内的多份单曲 ZIP。后台周期扫描，首次索引可能较慢。
- 正式入库选择自动来源时，优先使用在线电脑。电脑离线时新上传回退到服务器。电脑独有的文件在离线时不可下载，恢复后可重新访问。服务器已有的谱包不会自动迁移。
- 正式上传写入谱面目录内的 `.adx-library\uploads`。默认电脑新增配额 4 GiB，索引和日志在 `.adx-library` 内。房间临时分享不会自动加入正式谱库。默认传输经网关转发。
- 配置电脑存储后，联机与下载事件优先写入电脑，断线期间由服务器暂存。请一并备份谱面和 `.adx-library`。

## 1. 准备电脑

在 Windows 的项目根目录运行 PowerShell。确保 Python 3.11、OpenSSH 客户端和任务计划程序可用，当前用户能读写指定谱面目录。不要复用服务器管理私钥。以下为首次安装，新文件名如已存在先核实，不要覆盖。

```powershell
New-Item -ItemType Directory -Path .local -Force | Out-Null
ssh-keygen.exe -t ed25519 -f .local\pc-tunnel -C adx-room-pc
```

计划任务采用非交互登录。使用已解锁的 SSH agent，或妥善保护仅限隧道用途的专用密钥。使用已有的受信管理通道将 `pc-tunnel.pub` 上传到服务器。私钥留在电脑上。通过服务器控制台核实 SSH ED25519 主机公钥指纹，保存核验过的 OpenSSH 主机记录为 `.local\known_hosts`。记录需匹配下方使用的主机名和 SSH 端口。不能只依赖未核验的网络扫描结果。

## 2. 配置受限隧道

在服务器的源码目录执行 `sudo bash deploy/install-tunnel.sh /实际路径/pc-tunnel.pub`。脚本只接受新账号，公钥仅允许反向监听指定地址，并限制命令和本地转发目标。如需调整 sshd，请只针对 `adx-room-tunnel` 账号配置，保留已有 SSH 会话，确认生效配置为 `GatewayPorts no`、`AllowTcpForwarding remote` 和 `PermitListen 127.0.0.1:18766`。可配 `ClientAliveInterval 20` 和 `ClientAliveCountMax 3` 回收断网后的旧监听。修改后先用 `sudo sshd -t` 校验，再按发行版重载并核对管理连接。不要开放公网 18766。

通过受信的加密通道仅将服务器 `/etc/adx-room/pc.env` 取回到电脑 `.local\pc.env`，该文件只包含电脑专用的存储密钥。限制 `.local` 的访问权限，勿分发 `gateway.env` 或 `library.env`。

## 3. 启动和验证

用自己的服务器 SSH 地址和谱面目录替换示例。`-WhatIf` 只检查本地路径和参数。去掉该选项才会为当前用户创建并启动两个计划任务。非默认 SSH 端口加 `-SshPort`，修改上传配额用 `-Quota` 指定字节数。

```powershell
.\deploy\start-pc-library.ps1 -Server rooms.example.org -ChartRoot 'D:\Charts' -WhatIf
.\deploy\start-pc-library.ps1 -Server rooms.example.org -ChartRoot 'D:\Charts'
Get-ScheduledTask -TaskName 'ADX Room PC Library','ADX Room PC Tunnel'
```

任务在用户登录后自动运行，每分钟尝试补启动已退出的任务。同名任务存在时脚本停止，请检查原设置。在 Linux 端用 `ss -ltn` 确认只有回环地址监听 18766。在维护窗口将 `/etc/adx-room/gateway.env` 的 `ADX_PC_LIBRARY_PORT=0` 改成 `ADX_PC_LIBRARY_PORT=18766`，保留 `ADX_PC_STORAGE_SECRET`，重启 `adx-room`。启用时会断开活动房间。

登录网页谱库，选择外部谱库确认文件和封面。用有权限的账号自动选源上传一首全新的测试曲，查看电脑上传目录。获准中断隧道后，暂时停用并停止 `ADX Room PC Tunnel`，用另一首新曲验证服务器回退，然后重新启用并启动任务，确认两个来源恢复。重复曲会被查重，不能用它判断落盘位置。永久停用时先将网关电脑端口还原为 0，在维护窗口重启网关，停用这两个任务并撤销专用隧道公钥，保留谱库数据。
