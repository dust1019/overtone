# 构建和发布 overtone 客户端

[返回项目首页](../README.md) · [安装和使用指南](usage.md)

Android 和 Windows 都会把共享 Web 界面打进安装包。更新服务器上的网页后，已安装的客户端仍需单独构建和发布新版。

## 配置服务入口

独立部署时，构建前先将以下示例地址替换为自己的服务入口。两条线路应指向同一套服务，地址只含协议、主机和可选端口。

| 入口 | Android | Windows |
| --- | --- | --- |
| 外网 | 构建时导出 `MYMUSIC_ANDROID_SERVER_ORIGIN`，值与服务端 `MYMUSIC_ORIGIN` 一致，使用 HTTPS | 修改 [transport.cjs](../desktop/transport.cjs) 的 `routes.wan.origin` |
| 内网 | 修改 [app/build.gradle](../frontend/android/app/build.gradle) 中的 `LAN_ORIGIN` | 修改同一份 `transport.cjs` 的 `routes.lan.origin` |

内网地址需与服务端 `MYMUSIC_LAN_ORIGIN` 一致，使用私有 IPv4。若在可信局域网使用 HTTP，还要把 Android [网络安全配置](../frontend/android/app/src/main/res/xml/network_security.xml) 的 `domain` 改成该 IP，不含协议和端口。客户端优先尝试内网，失败时回退到外网。改动服务端环境变量后，已打包的地址不会自动变更。

## 准备构建环境

在 Linux 上准备 Bash、Node.js 24、npm、Python 3.11+ 和 OpenSSL 3。从仓库根目录执行下列命令。先导出 `DATA_ROOT`，指向仓库外的绝对路径。执行 `publish` 时，服务端须能读取该目录下的 `releases`，可先用独立目录测试。

```bash
: "${DATA_ROOT:?请先设置并导出 DATA_ROOT}"
npm ci --prefix frontend
sign="$DATA_ROOT/signing"
install -d -m 700 "$sign"
code=1
version=1.0.0
notes="$DATA_ROOT/release-notes.md"
```

上面是首次发布的示例值。每个平台独立递增 `code`，版本名使用 `主版本.次版本.补丁版本`。发布前将本次更新说明写入 `"$notes"`，可参考 [历史说明](releases/)。

**签名初始化仅供首次独立部署。** 已有安装用户时，请跳过初始化，恢复并沿用原密钥、口令和对应的证书指纹或公钥。备份签名材料，私钥、口令和构建产物均应留在 Git 仓库外。

## Android

准备 JDK 21、Android SDK Platform 36 和 Build Tools 36.0.0，导出 `JAVA_HOME` 和 `ANDROID_HOME`。项目自带 Gradle Wrapper。默认应用 ID 为 `us.acekor.mymusic`，覆盖升级需保持应用 ID 和签名一致。

首次初始化用于 APK 签名的 PKCS#12 密钥库，并保存证书的 SHA-256 指纹。脚本使用别名 `mymusic`，密钥和库共用口令。

```bash
(
  set -euo pipefail
  umask 077
  cd "${sign:?}"
  for file in mymusic.p12 password certificate-sha256.txt; do
    if [[ -e $file || -L $file ]]; then echo "已存在签名材料，停止初始化" >&2; exit 1; fi
  done
  openssl rand -hex 32 > password
  "$JAVA_HOME/bin/keytool" -genkeypair -alias mymusic -keyalg RSA -keysize 3072 \
    -validity 10000 -dname "CN=overtone Android" -storetype PKCS12 \
    -keystore mymusic.p12 -storepass:file password
  "$JAVA_HOME/bin/keytool" -exportcert -alias mymusic -keystore mymusic.p12 \
    -storepass:file password | sha256sum | cut -d ' ' -f 1 > certificate-sha256.txt
)
```

[构建脚本](../scripts/build-android) 会重建界面、同步 Capacitor 并生成签名 APK，通过 `aapt2` 和 `apksigner` 校验包名、版本号与证书指纹，输出安装包 SHA-256。

```bash
scripts/build-android "$code" "$version"
apk="$DATA_ROOT/releases/candidates/mymusic-$code.apk"
```

## Windows 10/11 x64

安装 NSIS（提供 `makensis`）、curl 和 uv。首次初始化 Ed25519 更新密钥时，下列命令会**替换当前源码副本中的示例公钥**。务必在构建首个客户端前完成，后续构建保留相同公钥。

```bash
(
  set -eu
  umask 077
  key="${sign:?}/windows-update-private.pem"
  if [[ -e $key || -L $key ]]; then echo "已有更新私钥，停止初始化" >&2; exit 1; fi
  openssl genpkey -algorithm ED25519 -out "$key"
  openssl pkey -in "$key" -pubout -out desktop/update-public.pem
)
```

[构建脚本](../scripts/build-windows) 校验 Electron x64 压缩包的 SHA-256，打包共享界面并生成当前用户安装器。Windows 的 `code` 取值为 1–65535。`check` 会核对安装包版本资源并输出 SHA-256。

```bash
scripts/build-windows "$code" "$version"
exe="$DATA_ROOT/releases/candidates/overtone-windows-$code-setup.exe"
uv run --script scripts/release-windows.py check "$exe" \
  --version-code "$code" --version-name "$version"
```

- **更新清单签名**由发布脚本使用 Ed25519 私钥生成。客户端用内置公钥验签，随后核对完整安装包的大小和 SHA-256。
- **EXE 发布者签名**需要独立的 Authenticode 代码签名身份。默认未配置时生成未签名 EXE。若已接入签名服务，设置 `OVERTONE_AUTHENTICODE_SIGNER` 指向接收单个文件路径并原地写入 SHA-256 签名及 RFC 3161 时间戳的程序，`OVERTONE_SIGNTOOL` 指向 Windows SDK SignTool 或其代理。在上述构建命令末尾追加 `--require-authenticode`，主程序、启动器和安装包都通过验证后才会生成候选包。

## 发布与验证

构建只生成候选包。核对版本、摘要和签名后，按目标平台执行相应命令。`publish` 会切换该站点登录后的下载入口和客户端更新清单。

```bash
# Android
python3 scripts/release-apk.py publish "$apk" \
  --version-code "$code" --version-name "$version" --notes-file "$notes"

# Windows
uv run --script scripts/release-windows.py publish "$exe" \
  --version-code "$code" --version-name "$version" --notes-file "$notes"
```

1. 登录桌面网页版，在「下载 APP」核对版本和文件大小，下载后对比 SHA-256。Android 清单位于 `/download/version.json`，Windows 清单位于 `/download/windows/version.json`。
2. 在旧版客户端打开「我的 → 检查更新」，验证提示、安装和升级后的登录与离线歌曲。Android 真机还应测试锁屏、通知栏、蓝牙及飞行模式下重启播放。
3. 在 Windows 测试选择安装位置、覆盖升级和根目录 `Uninstall.exe`。分别记录安装包版本、SHA-256、更新清单验签结果和 EXE 的 Authenticode 状态。
