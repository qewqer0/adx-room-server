# 在一台 Linux 主机上部署

用 Cloudflare 免费额度部署独立房间时，请先看[另一种开服方法](../cloudflare/README.md)。以下步骤仅适用于自建 Linux 服务。

下面以 systemd、Node.js 24、Python 3.11、Git、npm 和 Caddy 2 为例。安装前核实系统架构和软件来源，确认 `/usr/bin` 或 `/usr/local/bin` 中的 `node`、`python3` 可用。默认服务器存谱，无需第三方存储。安装后可以[接入 Windows 电脑](PC.md)。

## 1. 检查主机

把 `rooms.example.org` 换成自己可用的域名，A 记录指向服务器。只在 IPv6 可用时设置 AAAA。按所在区域和云厂商要求检查域名接入条件。使用 [Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https) 时，允许公网 TCP 80、443 到达前端。SSH 只向管理端开放。网关 8780 和谱库 18767、18766 仅用回环地址。

```sh
node -v
python3 --version
caddy version
df -h /opt /var
free -h
getent hosts rooms.example.org
ss -ltn
systemctl list-unit-files 'adx-room*'
getent passwd adx-room
```

已有同名账号、安装目录或服务时，先查清来源。以下首次安装命令供新实例使用。已有站点应复用当前反代，只新增目标域名的站点配置。

## 2. 普通用户构建

在目标主机的独立目录，使用普通用户执行。不要从 Windows 拷贝 node_modules。以下每一步成功后再继续，测试会启动临时进程。

```sh
git clone https://github.com/qewqer0/adx-room-server.git
cd adx-room-server
git rev-parse HEAD
npm ci --include=dev --no-audit --no-fund
npm run check
npm run build
npm test
python3 -B -m unittest discover -s tests -p 'test_*.py'
python3 -B tests/run_library_api.py
```

## 3. 首次安装

先审核部署脚本。以下命令从仓库根目录运行，复制构建产物和运行文件。`release` 必须是新目录，`current` 必须尚不存在。服务账号不需要交互登录。

```sh
sudo useradd --system --user-group --no-create-home --shell "$(command -v nologin)" adx-room
sudo install -d -m 0755 /opt/adx-room/releases
release="/opt/adx-room/releases/$(git rev-parse HEAD)"
sudo mkdir -m 0755 "$release"
sudo cp -R node_modules *.mjs *.html library.py package.json "$release/"
sudo chmod -R a+rX "$release"
sudo ln -sT "$release" /opt/adx-room/current
sudo python3 -B deploy/configure.py rooms.example.org
sudo install -m 0644 deploy/adx-room*.service /etc/systemd/system/
sudo systemd-analyze verify /etc/systemd/system/adx-room{,-library}.service
sudo systemctl daemon-reload
sudo systemctl enable --now adx-room-library.service adx-room.service
systemctl is-active adx-room-library adx-room
node deploy/verify.mjs http://127.0.0.1:8780
```

使用 Bash 执行上面的花括号展开。若网关正在启动，先看 `sudo journalctl -u adx-room -u adx-room-library -n 50 --no-pager`，出现监听日志后再测。配置生成器拒绝覆盖已有目录。管理员在主机的私密终端查看 `/etc/adx-room/gateway.env` 中的 `ADX_ACCOUNT_ADMIN_TOKEN`，在 HTTPS 管理页使用。不要将配置内容写入报告或提交 Git。

## 4. 上线和验收

`/etc/adx-room/Caddyfile` 是单站点示例。先备份现有 Caddy 配置。将生成的站点块合并到 `/etc/caddy/Caddyfile` 或其已启用的独立导入文件，保留其他站点。只在明确使用空白、独占主机时才可用示例作为整个配置。请保留 [reverse_proxy](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy) 的 `header_up X-ADX-Client-IP {remote_host}` 覆盖规则，防止多个玩家共用回环 IP 配额。更换代理时同样要覆盖此请求头或将 `ADX_TRUST_LOCAL_PROXY` 设为 0，并支持 WebSocket Upgrade、X-Player 和至少 24 MiB 的请求体。

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl enable --now caddy
sudo systemctl reload caddy
curl -fsS https://rooms.example.org/api/health
node deploy/verify.mjs https://rooms.example.org
```

再从服务器外的同一份构建目录运行最后一条命令，确认 DNS、受信 TLS、两人加入、WSS 和离开。仅在授权主机运行，脚本会消耗一次建房配额。管理员在 `/library/admin` 创建拥有上传和下载权限的账号，用该账号访问 `/library`，确认服务器来源在线，上传一首有分发权的测试谱面并核对下载。访客无需谱库账号即可进房。默认自助注册开放，新账号待审核。

## 数据与更新

| 位置 | 用途 |
| --- | --- |
| `/etc/adx-room` | 服务配置、存储密钥和管理令牌，需单独加密备份 |
| `/var/lib/adx-room` | 账号、会话、审核记录、房间数据、临时谱包和待投递日志 |
| `/var/lib/adx-room-library` | 正式谱包、索引。未启用电脑时也存放联机和下载活动日志 |
| `/opt/adx-room/releases` | 各提交的程序目录，`current` 链接指向当前版本 |

默认服务器正式上传配额 256 MiB，修改谱库单元的 `--quota` 调整。房间共享缓存另计，默认 256 MiB。上传单包上限 24 MiB。活动日志最长保留 30 天并限制条数。请告知成员日志用途，限制数据目录访问权限。

更新前核实房间空闲或取得中断授权，记录 `readlink -f /opt/adx-room/current`。在维护窗口停止写入，备份配置和两个数据目录，包括 SQLite 相关文件。新版本按第 2 步构建，按第 3 步创建新的版本目录并复制文件，保留已有配置和服务账号。核对单元差异。使用 `sudo ln -sfnT "$release" /opt/adx-room/current` 切换，必要时先更新单元并执行 `sudo systemctl daemon-reload`。依次重启谱库和网关，重做验收。若失败，将链接切回记录的目录并恢复配套单元，检查数据兼容性后重启。保留新数据，避免直接覆盖数据库。
