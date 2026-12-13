'use strict'

const { app, BrowserWindow, ipcMain, Menu, protocol, safeStorage, screen, session, shell, Tray } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { createTransport } = require('./transport.cjs')
const { createOffline } = require('./offline.cjs')
const { createUpdater } = require('./update.cjs')
const { createWindowsShell } = require('./windows-shell.cjs')
const { APP_ID, prepareWindowsLaunch } = require('./windows-launch.cjs')
const { version, versionCode } = require('./package.json')

const home = 'overtone://app/'
const miniURL = home + 'mini-player.html'
const isWindows = process.platform === 'win32'
const dist = path.join(__dirname, 'dist')
const contentPolicy = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; frame-src 'none'; base-uri 'self'; form-action 'self'"
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.webp': 'image/webp', '.jpeg': 'image/jpeg', '.jpg': 'image/jpeg', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff' }

protocol.registerSchemesAsPrivileged([{ scheme: 'overtone',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }])

let mainWindow, windowsShell
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    if (windowsShell) return windowsShell.restore()
    if (mainWindow?.isMinimized()) mainWindow.restore()
    mainWindow?.focus()
  })
  app.whenReady().then(start).catch(() => {
    require('electron').dialog.showErrorBox('overtone', '无法启动桌面客户端，请重新安装。')
    app.quit()
  })
}
app.on('window-all-closed', () => app.quit())

async function start() {
  app.setAppUserModelId(APP_ID)
  const data = app.getPath('userData')
  let offline
  const transport = createTransport({ directory: data, safeStorage,
    onAccount: userId => offline.setAccount(userId) })
  offline = createOffline({ root: path.join(data, 'offline'), fetchTrack: transport.fetchPath,
    onChange: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('overtone:offline-changed') } })
  await transport.open()
  function account() {
    const user = transport.session().userId
    if (!user) throw Error('请先登录')
    return user
  }
  const updater = createUpdater({ fetchPath: transport.fetchPath, versionCode, assertAccount: account,
    publicKey: fs.readFileSync(path.join(__dirname, 'update-public.pem')), temporary: app.getPath('temp'), quit: () => app.quit() })

  const privateSession = session.fromPartition('persist:overtone')
  privateSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  privateSession.setPermissionCheckHandler(() => false)
  privateSession.protocol.handle('overtone', async request => {
    const url = new URL(request.url)
    if (url.host !== 'app' || url.username || url.password) return new Response(null, { status: 403 })
    const relative = url.pathname + url.search
    if (url.pathname.startsWith('/api/v1/') || url.pathname.startsWith('/download/') || url.pathname === '/healthz') {
      await transport.readyAccount()
      if (transport.session().hasSession && ['GET','HEAD'].includes(request.method)) {
        const cached = await offline.respond(request)
        if (cached) return cached
      }
      try {
        return await transport.fetchPath(relative, { method: request.method, headers: request.headers,
          body: request.body, signal: request.signal })
      } catch {
        return new Response(JSON.stringify({ detail: '暂时连接不上 overtone' }), { status: 503,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } })
      }
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
    let filename = url.pathname === '/' || url.pathname === '/index.html' || (isWindows && url.href === miniURL) ? 'index.html' : null
    if (/^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname)) filename = url.pathname.slice(1)
    if (!filename) return new Response(null, { status: 404 })
    const mime = types[path.extname(filename)]
    if (!mime) return new Response(null, { status: 404 })
    try {
      const bytes = await fs.promises.readFile(path.join(dist, filename))
      return new Response(request.method === 'HEAD' ? null : bytes, { headers: {
        'content-type': mime, 'content-security-policy': contentPolicy, 'x-content-type-options': 'nosniff',
      } })
    } catch { return new Response(null, { status: 404 }) }
  })

  const caption = light => ({ color: '#00000000', symbolColor: light ? '#1E1E20' : '#F2F2F4', height: 44 })
  const methods = {
    setAppearance: light => {
      if (!isWindows || typeof light !== 'boolean') return
      mainWindow.setTitleBarOverlay(caption(light))
      mainWindow.setBackgroundColor(light ? '#F3F2EF' : '#101012')
    },
    getSessionState: () => transport.session(),
    getAppVersion: () => ({ versionName: version, versionCode }),
    getConnectionState: refresh => transport.refresh(refresh === true || refresh?.refresh === true),
    signOut: () => transport.signOut(),
    checkUpdate: () => updater.check(), installUpdate: code => updater.install(code),
    openLocalFolder: async () => {
      const directory = offline.snapshot().storagePath
      if (await shell.openPath(directory)) throw Error('无法打开本地音乐文件夹')
    },
    listOffline: () => offline.snapshot(), setOfflineLimit: gb => offline.setLimit(gb),
    clearOffline: () => offline.clear(), trackFinished: track => offline.trackFinished(track), protect: track => offline.protect(track),
    saveTrack: id => offline.saveTrack(id), removeTrack: id => offline.removeTrack(id),
    savePlaylist: id => offline.savePlaylist(id), removePlaylist: id => offline.removePlaylist(id),
    syncPlaylists: () => offline.syncPlaylists(),
  }
  for (const [name, handler] of Object.entries(methods)) {
    ipcMain.handle('overtone:' + name, async (event, ...args) => {
      const frame = event.senderFrame
      if (!mainWindow || event.sender !== mainWindow.webContents || !frame ||
          frame !== event.sender.mainFrame || !frame.url.startsWith(home)) throw Error('无效的客户端操作')
      if (!['getSessionState', 'getAppVersion', 'getConnectionState', 'signOut', 'setAppearance'].includes(name)) {
        await transport.readyAccount()
        account()
      }
      return handler(...args)
    })
  }

  const icon = path.join(__dirname, 'overtone.ico')
  const webPreferences = { session: privateSession, preload: path.join(__dirname, 'preload.cjs'),
    nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true }
  mainWindow = new BrowserWindow({ width: 1200, height: 800, minWidth: 1024, minHeight: 680,
    ...(isWindows && { show: false, titleBarStyle: 'hidden',
      titleBarOverlay: caption(false) }),
    title: 'overtone', icon, backgroundColor: '#101012', autoHideMenuBar: true,
    webPreferences: { ...webPreferences, backgroundThrottling: !isWindows } })
  lockWindow(mainWindow, home)
  if (isWindows) {
    const launchDetails = prepareWindowsLaunch({ app, shell })
    if (launchDetails) mainWindow.setAppDetails(launchDetails)
    windowsShell = createWindowsShell({ app, BrowserWindow, Menu, Tray, screen, ipcMain,
      mainWindow, home, miniURL, icon, webPreferences, lockWindow, positionFile: path.join(data, 'taskbar-position.json') })
    mainWindow.show()
  }
  await mainWindow.loadURL(home)
  await windowsShell?.start().catch(() => {})
}

function lockWindow(win, url) {
  win.removeMenu()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event, target) => {
    if (target.split('#')[0] !== url) event.preventDefault()
  })
  win.webContents.on('will-attach-webview', event => event.preventDefault())
}
