<p align="center"><img src="frontend/src/assets/overtone-icon.svg" alt="" width="88" height="88"></p>
<h1 align="center">overtone</h1>
<p align="center">把 NAS 上的音乐带到浏览器、Android 和 Windows。</p>
<p align="center">
  <a href="docs/usage.md">听歌指南</a> ·
  <a href="#本机快速体验">本机快速体验</a> ·
  <a href="docs/deployment.md">NAS 部署</a> ·
  <a href="docs/clients.md">构建客户端</a> ·
  <a href="docs/releases/">版本记录</a>
</p>

overtone 是一个自托管音乐库。把服务指向已有的音乐目录，就能按歌曲、歌手和专辑浏览，查看封面与同步歌词。家人可以共用一份曲库，分别保存收藏、歌单和播放记录。出门前把歌曲下载到手机或电脑，断网后也能听。

**已有站点？** 直接用浏览器打开，输入管理员分配的用户名即可。需要安装客户端时，在电脑网页版登录后点「下载 APP」。具体操作见[使用指南](docs/usage.md)。

> [!IMPORTANT]
> 当前版本只用用户名选择档案，知道管理员用户名的人也能进入管理页。请限定在可信网络内使用。需要远程访问时，请先使用 VPN 或配置独立的身份验证，避免直接暴露站点。

## 三种听法

| 平台 | 适合的场景 | 下载到本地后 |
| --- | --- | --- |
| Web | 随时打开曲库，搜索、播放、整理歌单 | 由浏览器保存音频文件 |
| Android | 通勤时后台播放，用锁屏和通知栏控制 | 在「我的 → 离线曲库」收听 |
| Windows 10/11 x64 | 桌面听歌，使用任务栏控制播放 | 在「我的 → 本地」收听或打开文件夹 |

### 音乐如何入库

- **已有音乐**　服务启动时扫描音乐目录，此后约每分钟检查一次变化。支持索引 FLAC、MP3、M4A、WAV、Opus 等格式。实际播放能力取决于浏览器和设备。
- **网络音乐**　可选接入 SQMusic，在「搜索」中同时查看 NAS 与网络结果。试听后选「下载至 NAS」即可加入共享曲库。未接入时，NAS 曲库可以独立使用。
- **离线收听**　选「下载至本地」将歌曲保存到当前设备。尚未入库的网络歌曲会先由 SQMusic 写入 NAS。请只下载有权保存的音乐。

## 本机快速体验

下面的命令适用于装有 Bash、Python 3.12（含 venv）、Node.js 24、npm 和 Caddy 2 的 Linux 环境。先进入项目根目录。演示会生成三段带封面和歌词的测试音频，使用独立的临时目录，无需挂载 NAS。

### 1. 安装依赖并构建网页

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/requirements.txt
npm --prefix frontend ci
npm --prefix frontend run build
```

如果系统缺少 `venv` 或 `ensurepip`，也可在新目录中使用 uv。将前两行替换为 `uv venv --python python3 .venv` 和 `uv pip install --python .venv/bin/python -r backend/requirements.txt`，然后继续运行两条 npm 命令。

### 2. 启动本机演示

```bash
export MYMUSIC_PYTHON="$PWD/.venv/bin/python"
export MYMUSIC_CADDY="$(command -v caddy)"
demo="$(mktemp -d)" || exit 1
export DATA_ROOT="$demo/data" MUSIC_ROOT="$demo/music"
export MYMUSIC_ORIGIN=http://127.0.0.1:15773
export MYMUSIC_HTTP_LISTEN="$MYMUSIC_ORIGIN"
export MYMUSIC_BACKEND_PORT=18080
export MYMUSIC_LAN_ORIGIN='' MYMUSIC_INSECURE_DEV=1 SQMUSIC_TOKEN=''
mkdir -p "$DATA_ROOT" "$MUSIC_ROOT"
"$MYMUSIC_PYTHON" tests/prepare_library.py "$MUSIC_ROOT"
scripts/serve
```

### 3. 播放第一首歌

在同一台机器打开 [本机演示](http://127.0.0.1:15773/)，输入演示管理员名 `admin` 登录。进入「曲库」，播放《海岸线》，点击底部封面查看歌词。按 `Ctrl+C` 停止服务。

再次执行第 2 步会创建全新的演示目录。长期使用请参考 [NAS 部署与 SQMusic 配置](docs/deployment.md)，选择持久化数据目录，并关闭开发模式。**请勿对真实曲库运行样本生成脚本。**

## 项目结构

代码中的 `MyMusic`、`MYMUSIC_*` 以及 Android 应用 ID 沿用项目早期命名。

| 目录 | 内容 |
| --- | --- |
| [backend/](backend/) | FastAPI、SQLite、曲库索引、成员档案与 SQMusic 接口 |
| [frontend/src/](frontend/src/) | Web、Android 和 Windows 共用的 React 与 TypeScript 界面 |
| [frontend/android/](frontend/android/) | Capacitor、Media3、后台播放与离线存储 |
| [desktop/](desktop/) | Electron 宿主、离线曲库、更新验证和 NSIS 安装器 |
| [deploy/](deploy/) · [scripts/](scripts/) | Caddy 配置、启动、客户端构建与发布脚本 |
| [tests/](tests/) | 合成曲库、浏览器和客户端测试 |

[开发与验证](docs/verification.md) · [设计规范](docs/design/DESIGN_SYSTEM.md) · [Android 构建与 Windows 打包](docs/clients.md)
