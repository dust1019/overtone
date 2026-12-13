# 开发与验证

[项目首页](../README.md) · [部署说明](deployment.md) · [客户端构建](clients.md)

先完成首页的依赖安装与 Web 构建。以下命令从仓库根目录执行。

## 后端与桌面逻辑

```bash
.venv/bin/python -m pip install pytest
.venv/bin/python -m pytest -q backend tests/test_windows_authenticode.py
node --test desktop/*.test.cjs tests/windows-offline.test.cjs
```

若用 uv 创建了不带 pip 的环境，第一行改为 `uv pip install --python .venv/bin/python pytest`。

测试使用隔离目录、模拟请求和合成数据。Windows 的 Node 测试覆盖宿主逻辑、离线存储等行为。签名检查的单元测试不代表任何特定 EXE 已签名。

## 浏览器

需要 curl、Caddy、Node、Playwright 及其 Chromium 和系统依赖。运行前确认本机端口 15173 和 18000 空闲。

```bash
export MYMUSIC_TEST_CACHE="$(mktemp -d)"
export MYMUSIC_PYTHON="$PWD/.venv/bin/python"
export MYMUSIC_CADDY="$(command -v caddy)"
export PLAYWRIGHT_BROWSERS_PATH="$MYMUSIC_TEST_CACHE/browsers"
npm install --prefix "$MYMUSIC_TEST_CACHE/mymusic-playwright" playwright
"$MYMUSIC_TEST_CACHE/mymusic-playwright/node_modules/.bin/playwright" install chromium
tests/run-web
```

脚本生成独立曲库并启动服务。截图保存在 `$MYMUSIC_TEST_CACHE/mymusic-verification`，可用 `MYMUSIC_SCREENSHOTS` 覆盖。请勿提交私人截图或真实音乐样本。浏览器中的原生桥接模拟仅用于检查共享界面。Android 真机、Windows 桌面、实际 SQMusic 和外部网络入口分别实测。

## 客户端交付前

- Android 核对包名、版本号和证书，在设备上检查后台播放、锁屏控制、断网重启与覆盖安装。
- Windows 分别核对版本号、安装包 SHA-256、更新清单签名与 Authenticode。用真实 Windows 系统验证安装、升级与卸载。
- Web 登录后核对应用下载页，验证匿名访问被拒绝，已登录用户取得的版本和安装包一致。
