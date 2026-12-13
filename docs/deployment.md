# NAS 部署与 SQMusic 配置

[项目首页](../README.md) · [使用指南](usage.md) · [客户端构建](clients.md)

如果只想体验界面，先按[本机演示](../README.md#本机快速体验)运行。长期部署时，在一台可以读取音乐目录的 Linux 主机上安装相同的依赖并构建 Web。以下命令均从项目根目录运行。

## 准备数据和服务入口

1. 准备一个可写、可持久化的 `DATA_ROOT`，用于 SQLite 数据库、服务配置、缓存和客户端发布文件。不要将这个目录放进静态网站目录或 Git 仓库。
2. 将已有音乐目录挂载到 `MUSIC_ROOT`。浏览和播放只需要读权限。若要用编辑歌名功能改动实际文件名，服务还需目录写权限。建议先用副本测试。将同名 `.lrc` 歌词、`cover.jpg` 或 `folder.png` 与音频放在同一目录。
3. 在可信网络内配置站点。以下示例由同一台主机上的 HTTPS 反向代理转发到 `127.0.0.1:5173`。替换域名和目录，按实际环境调整监听地址。跨容器部署时，务必限制后端端口的访问范围。

```bash
export MYMUSIC_PYTHON="$PWD/.venv/bin/python"
export MYMUSIC_CADDY="$(command -v caddy)"
export DATA_ROOT="$HOME/.local/share/overtone"
export MUSIC_ROOT="/mnt/nas/music"
export MYMUSIC_ORIGIN=https://music.example.com
export MYMUSIC_HTTP_LISTEN=http://127.0.0.1:5173
export MYMUSIC_LAN_ORIGIN='' MYMUSIC_INSECURE_DEV=0
export MYMUSIC_BACKEND_PORT=8000
mkdir -p "$DATA_ROOT"
scripts/serve
```

脚本启动 Caddy 和 FastAPI。Caddy 提供 `frontend/dist`，将 `/api`、`/download` 和 `/healthz` 转给回环地址上的 FastAPI。外层代理负责 HTTPS。另开终端执行 `curl -fsS http://127.0.0.1:5173/healthz`，正常响应包含 `"status":"ok"`。首次扫描大曲库时，启动可能需要一段时间。

[.env.example](../.env.example) 列出环境变量示例。启动脚本不会自动读取 `.env`，请通过服务管理器注入变量，或在当前终端中显式导出。持久运行时，将工作目录设为项目根目录，用同一服务用户执行 `scripts/serve`。

| 设置 | 用途 |
| --- | --- |
| `MYMUSIC_ORIGIN` | 浏览器实际使用的主入口，包含协议和必要的端口，不带路径 |
| `MYMUSIC_LAN_ORIGIN` | 可选的私网 IPv4 完整入口，例如 `http://192.168.50.20:38222`。不用时显式设为空字符串 |
| `MYMUSIC_HTTP_LISTEN` | Caddy 实际监听地址。设置内网入口后，还需让客户端能够从该入口访问 Caddy |
| `MYMUSIC_TRUSTED_PROXY_IPS` | 仅填 Caddy 直连的可信代理 IP，多个地址用空格分隔。代理应正确处理 `X-Forwarded-For` |
| `MYMUSIC_INSECURE_DEV` | 只在本机 HTTP 演示时设为 `1`，正式入口请保留 `0` |

**账号与访问控制**　新数据库的初始管理员名为 `admin`。进入「我的 → 管理用户」创建成员，通过「我的 → 登录记录」查看近期登录。每个档案单独保存收藏、歌单和历史，管理员与成员共用曲库。仅凭用户名即可进入档案，HTTPS 本身无法限制访问者的身份。请先限制网络访问，再开放服务。原生客户端的入口需在[打包前单独配置](clients.md)。

## 可选接入 SQMusic

只播放 NAS 音乐时可以跳过本节。需要网络搜索、试听和永久下载时，单独运行 SQMusic，确保它对共享曲库有写权限。启用 SQMusic 的「文件存在时不下载」，将 `SQMUSIC_EXPECTED_DOWNLOAD_PATH` 设为 **SQMusic 看到的下载目录**。它与 overtone 的 `MUSIC_ROOT` 应指向同一份文件。

在前述启动环境中增加以下变量，按自己的 SQMusic 服务调整，然后重新启动 overtone。若此前使用了演示配置，请先确保 `DATA_ROOT` 已指向正式数据目录。

```bash
export SQMUSIC_URL=http://127.0.0.1:38225
export SQMUSIC_EXPECTED_DOWNLOAD_PATH=/music
unset SQMUSIC_TOKEN
```

选择一种认证方式即可。

- **独立令牌文件**　将有效令牌写入 `$DATA_ROOT/config/sqmusic-token`，仅允许服务用户读写（权限 `0600`）。替换文件后后续请求会读取新值。
- **自动续期**　在可信终端执行 `"$MYMUSIC_PYTHON" -m backend.sqmusic_login`，核对地址再输入 SQMusic 登录信息。程序验证搜索后保存令牌和 `$DATA_ROOT/config/sqmusic-login.json`。该文件含明文密码，仅供服务用户读取。地址或密码改变后请重新录入。移走登录文件可停用续期。

若设置了环境变量 `SQMUSIC_TOKEN`，即使内容为空也会覆盖文件配置并禁用自动续期。请勿把令牌、登录文件、数据库、音乐或签名私钥放进 Git。

## 更新与排查

- **更新网页**　备份数据后，在源码目录重新安装对应依赖，执行 `npm --prefix frontend ci` 和 `npm --prefix frontend run build`，重启服务。移动端和 Windows 需要另行构建和分发。
- **备份**　停止服务后备份 `$DATA_ROOT/database`、配置及自己的签名材料。音乐目录另行备份。还原前请确认管理员标识及数据库版本匹配。此仓库提供独立部署的示例配置。
- **登录后又回到登录页**　核对浏览器地址、反向代理和入口变量是否一致，确认 HTTPS 与 Cookie 设置匹配。
- **曲库为空**　从服务进程所在的环境检查挂载和读权限，确认曲目非空且格式可识别。新文件通常在下一轮扫描后出现。
- **网络来源不可用**　检查地址、令牌和来源设置。若任务长期等待入库，核对两端挂载、下载目录及写权限。「我的 → NAS 下载」仅管理员可见。
