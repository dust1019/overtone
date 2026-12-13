'use strict'

const fs = require('node:fs')
const { SIZE, taskbarLayout, taskbarPlacement, canRemainDocked, dockTarget, nearTaskbar, floatBounds,
  positionValid, watchTaskbar } = require('./taskbar-layout.cjs')
const actions = new Set(['previous', 'toggle', 'next', 'favorite'])
const mediaSources = new Set(['nas', 'network', 'local'])
const pointValid = value => value && ['x', 'y'].every(key => Number.isFinite(value[key]) && Math.abs(value[key]) < 100000)
const channel = name => `overtone:taskbar:${name}`
const displayEvents = ['display-added', 'display-removed', 'display-metrics-changed']

function cleanState(value) {
  if (typeof value?.key !== 'string' || !value.key || value.key.length > 512) return null
  const text = field => typeof value[field] === 'string' ? value[field].slice(0, 256) : ''
  const artUrl = typeof value.artUrl === 'string' && value.artUrl.length <= 2048 &&
    /^\/api\/v1\/(?:tracks\/[^/?#]+\/art|online\/art)(?:\?[^#]*)?$/.test(value.artUrl) ? value.artUrl : ''
  return { key: value.key, title: text('title'), artist: text('artist'), artUrl,
    playing: value.playing === true, pending: value.pending === true,
    mediaSource: mediaSources.has(value.mediaSource) ? value.mediaSource : '',
    lossless: value.mediaSource !== 'network' && value.lossless === true,
    online: value.online === true, favorite: value.favorite === true, canFavorite: value.canFavorite === true }
}

function createWindowsShell({ app, BrowserWindow, Menu, Tray, screen, ipcMain, mainWindow, home, miniURL, icon,
  webPreferences, lockWindow, positionFile, observeTaskbar = watchTaskbar, dockGrace = 2200, startupDockWait = 3000 }) {
  let quitting = false
  let miniWindow, loaded = false, placed = false, stopProbe, layout, anchor, currentBounds, docked, drag
  let floating, preferDock = true, savedEnabled = false, waitingForDock, lossTimer
  let mainHiddenToTray = false, recovering = false, pendingLayout, confirmations = 0, lastBar, rejectedDock
  let state = null
  if (positionFile) {
    try {
      const value = JSON.parse(fs.readFileSync(positionFile, 'utf8'))
      if (positionValid(value)) { anchor = value; savedEnabled = true } // migrate 1.8.9's horizontal position
      else if (value && ['dock', 'float'].includes(value.mode)) {
        // Old versions saved a failed automatic fallback as if it were a deliberate drag.
        preferDock = value.dockPreference !== 1 || value.mode === 'dock'
        savedEnabled = value.enabled !== false // older saved positions belong to a previously used mini player
        if (positionValid(value.anchor)) anchor = value.anchor
        if (pointValid(value.floating)) floating = { x: value.floating.x, y: value.floating.y }
      }
    } catch {}
  }
  const tray = new Tray(icon)
  const enabled = () => Boolean(miniWindow && !miniWindow.isDestroyed())
  const send = (win, name, ...args) => {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send(channel(name), ...args)
  }

  function restore() {
    if (quitting || mainWindow.isDestroyed()) return
    if (mainHiddenToTray) {
      mainHiddenToTray = false
      mainWindow.setSkipTaskbar(false)
    }
    if (mainWindow.isMinimized()) mainWindow.restore()
    else if (!mainWindow.isVisible()) mainWindow.show()
    if (!mainWindow.isFocused()) mainWindow.focus()
  }
  tray.setToolTip('overtone')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开 overtone', click: restore },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]))
  tray.on('click', restore)
  mainWindow.on('close', event => {
    if (quitting) return
    event.preventDefault()
    mainHiddenToTray = true
    mainWindow.setSkipTaskbar(true)
    mainWindow.hide()
  })
  function clearLoss() { clearTimeout(lossTimer); lossTimer = undefined }
  function clearStartupDock() { clearTimeout(waitingForDock); waitingForDock = undefined }
  function beginQuit() { quitting = true; clearLoss(); clearStartupDock(); stopProbe?.(); stopProbe = undefined }
  app.on('before-quit', beginQuit)
  mainWindow.on('session-end', beginQuit)

  function setPlaced(value) {
    if (placed !== value) { placed = value; if (!quitting) send(mainWindow, 'placement', value) }
  }
  const sameBounds = (a, b) => Boolean(a && b && Object.keys(a).every(key => a[key] === b[key]))
  const nearBounds = (a, b) => Boolean(a && b && Object.keys(a).every(key => Math.abs(a[key] - b[key]) <= 1))
  function showAt(bounds, dockLayout) {
    if (quitting || !loaded || !enabled()) return false
    const actual = miniWindow.getBounds()
    if (!sameBounds(bounds, actual) && !(dockLayout && nearBounds(bounds, actual) && canRemainDocked(dockLayout, actual, 1))) {
      miniWindow.setBounds(bounds)
    }
    currentBounds = miniWindow.getBounds()
    const fits = () => nearBounds(bounds, currentBounds) &&
      (!dockLayout || canRemainDocked(dockLayout, currentBounds, 1))
    if (dockLayout && !fits()) return false
    if (!miniWindow.isVisible()) {
      miniWindow.showInactive()
      currentBounds = miniWindow.getBounds()
    }
    return fits()
  }
  function savePosition() {
    if (!positionFile) return
    try { fs.writeFileSync(positionFile, JSON.stringify({ enabled: savedEnabled, dockPreference: 1, mode: preferDock ? 'dock' : 'float', anchor, floating }), 'utf8') } catch {}
  }
  function undock(origin = floating, cursor) {
    docked = undefined
    setPlaced(false)
    return showAt(floatBounds(screen, origin, cursor, layout?.bar))
  }
  function retreat() {
    clearStartupDock()
    // Keep the preferred mode and anchor until the user actually moves the player.
    recovering = preferDock
    undock(docked ?? floating)
  }
  function dock(bounds) {
    if (!canRemainDocked(layout, bounds) || sameBounds(bounds, rejectedDock)) return false
    const previous = currentBounds
    if (!showAt(bounds, layout)) {
      // Some window managers clamp to the work area. Don't retry the same
      // refused position every time Explorer reports unchanged geometry.
      rejectedDock = bounds
      if (!docked && previous && miniWindow.isVisible()) showAt(previous)
      return false
    }
    rejectedDock = undefined
    docked = bounds
    setPlaced(true)
    clearStartupDock()
    recovering = false
    return true
  }

  // The work area is only a hint for remembering a drop while Explorer is
  // unavailable. Never cover unverified taskbar controls based on it.
  function taskbarEdge() {
    if (lastBar) return lastBar
    const { bounds, workArea } = screen.getPrimaryDisplay()
    if (!workArea) return
    const top = workArea.y - bounds.y
    const bottom = bounds.height - workArea.height - top
    if (bottom >= SIZE.height && bottom <= 128) return { ...bounds, y: workArea.y + workArea.height, height: bottom }
    if (top >= SIZE.height && top <= 128) return { ...bounds, height: top }
  }
  function dragTo(pointer) {
    if (!drag || !pointValid(pointer)) return
    if (!drag.active && Math.hypot(pointer.x - drag.start.x, pointer.y - drag.start.y) < 4) return
    if (!drag.active) rejectedDock = undefined
    drag.active = true
    drag.pointer = { ...pointer }
    const origin = { x: pointer.x - drag.offset.x, y: pointer.y - drag.offset.y }
    const bar = taskbarEdge()
    const primary = screen.getPrimaryDisplay().bounds
    const onPrimary = pointer.y >= primary.y && pointer.y < primary.y + primary.height
    const target = onPrimary && dockTarget(layout, pointer, drag.offset, docked)
    drag.anchor = undefined
    if (target && dock(target)) {
      drag.anchor = (target.x - bar.x) / bar.width
      return
    }
    if (onPrimary && nearTaskbar(bar, pointer, drag.offset, Boolean(docked))) {
      const keep = !layout && docked
      drag.anchor = Math.max(0, Math.min(1, ((keep ? docked.x : origin.x) - bar.x) / bar.width))
      if (keep) return
    }
    undock(origin, pointer)
  }
  function reconcileDock() {
    if (!loaded || quitting || drag || !preferDock || !layout) return
    const target = taskbarPlacement(layout, anchor, docked?.x)
    if (docked && nearBounds(target, docked) && nearBounds(target, miniWindow.getBounds())) return
    if (target && dock(target)) return
    if (docked) retreat()
  }
  function sameLayout(a, b) {
    return a && b && sameBounds(a.bar, b.bar) && a.spans.length === b.spans.length &&
      a.spans.every(([x, end], i) => x === b.spans[i][0] && end === b.spans[i][1])
  }
  function updateLayout(sample) {
    if (quitting || !enabled()) return
    if (loaded && miniWindow.isVisible() && sample?.covered && !sample.nativeGuard) miniWindow.moveTop()
    let next
    try { next = taskbarLayout(sample, screen) } catch { next = null }
    if (!next) {
      pendingLayout = undefined
      // Missing UIA data (including full-screen and auto-hide) is not evidence
      // of occupation. Expire stale drop targets, never an existing dock.
      if (docked && !drag && onPrimaryDisplay(docked) && !sameBounds(docked, rejectedDock) &&
          !nearBounds(docked, miniWindow.getBounds())) {
        if (!showAt(docked)) rejectedDock = docked
      }
      if (layout && !lossTimer) {
        lossTimer = setTimeout(() => { lossTimer = undefined; layout = undefined }, dockGrace)
        lossTimer.unref?.()
      }
      return
    }
    clearLoss()
    // Explorer can report transient icon positions while switching apps.
    // Confirm changed geometry before moving the live window, especially when
    // no gap remains. The first successful startup sample can be used directly.
    if ((layout || docked || recovering) && !sameLayout(layout, next)) {
      confirmations = sameLayout(pendingLayout, next) ? confirmations + 1 : 1
      pendingLayout = next
      if (confirmations < (docked && !next.spans.length ? 5 : 2)) return
    }
    if (!sameLayout(layout, next)) rejectedDock = undefined
    pendingLayout = undefined
    layout = next
    lastBar = layout.bar
    if (!loaded) return
    if (drag?.active) dragTo(drag.pointer)
    else reconcileDock()
  }
  function onPrimaryDisplay(rect) {
    const { bounds } = screen.getPrimaryDisplay()
    return rect.x >= bounds.x && rect.y >= bounds.y &&
      rect.x + rect.width <= bounds.x + bounds.width && rect.y + rect.height <= bounds.y + bounds.height
  }
  function displayChanged() {
    clearLoss()
    layout = pendingLayout = rejectedDock = undefined
    if (lastBar && !onPrimaryDisplay(lastBar)) lastBar = undefined
    if (!loaded) return
    if (docked && onPrimaryDisplay(docked)) {
      const { bounds } = screen.getPrimaryDisplay()
      lastBar = taskbarEdge() ?? { ...docked, x: bounds.x, width: bounds.width }
    } else if (docked) retreat()
    if (drag?.active) dragTo(screen.getCursorScreenPoint())
    else if (!docked && !waitingForDock) undock(currentBounds)
  }
  for (const event of displayEvents) screen.on(event, displayChanged)
  app.once('will-quit', () => {
    for (const event of displayEvents) screen.removeListener(event, displayChanged)
    tray.destroy()
  })

  async function setVisible(value) {
    if (value !== true) {
      savedEnabled = false
      savePosition()
      miniWindow?.destroy()
      return false
    }
    if (quitting || miniWindow) return enabled()
    const win = new BrowserWindow({ ...floatBounds(screen, floating), backgroundColor: '#00000000',
      title: 'overtone 任务栏迷你播放器', icon, show: false, frame: false, transparent: true,
      skipTaskbar: true, resizable: false, movable: false, enableLargerThanScreen: true,
      minimizable: false, maximizable: false, fullscreenable: false, hasShadow: false,
      webPreferences: { ...webPreferences, backgroundThrottling: false } })
    miniWindow = win
    win.setAlwaysOnTop(true, 'screen-saver')
    win.on('always-on-top-changed', (_event, onTop) => {
      if (onTop === false && !quitting && !win.isDestroyed()) win.setAlwaysOnTop(true, 'screen-saver')
    })
    win.on('closed', () => {
      if (miniWindow !== win) return
      miniWindow = undefined
      loaded = false
      layout = currentBounds = docked = drag = undefined
      pendingLayout = lastBar = rejectedDock = undefined
      recovering = false
      clearStartupDock()
      clearLoss()
      stopProbe?.()
      stopProbe = undefined
      setPlaced(false)
      if (!quitting) send(mainWindow, 'visibility', false)
    })
    win.webContents.on('render-process-gone', () => { if (!win.isDestroyed()) win.destroy() })
    lockWindow(win, miniURL)
    // Start the native probe while the hidden renderer is loading.
    try {
      const handle = win.getNativeWindowHandle?.()
      const hwnd = handle?.length === 8 ? handle.readBigUInt64LE().toString() : handle?.length === 4 ? String(handle.readUInt32LE()) : ''
      let buffered, sampling = true
      stopProbe = observeTaskbar(sample => {
        if (sampling) { buffered = sample; return }
        if (miniWindow === win) updateLayout(sample)
      }, hwnd)
      sampling = false
      if (buffered !== undefined) updateLayout(buffered)
    } catch { /* The fallback remains available if the probe cannot start. */ }
    try { await win.loadURL(miniURL) }
    catch (err) {
      if (win.isDestroyed()) return false
      win.destroy()
      throw err
    }
    if (quitting || miniWindow !== win || win.isDestroyed()) return false
    loaded = true
    savedEnabled = true
    savePosition()
    if (preferDock) {
      // Keep the new native window hidden until a verified slot is known or the
      // probe has had time to start. A late sample can recover from the fallback.
      reconcileDock()
      if (!docked) {
        if (stopProbe) {
          waitingForDock = setTimeout(retreat, startupDockWait)
          waitingForDock.unref?.()
        } else retreat()
      }
    } else undock()
    send(mainWindow, 'visibility', true)
    return true
  }

  function handle(name, getWindow, url, fn) {
    ipcMain.handle(channel(name), (event, ...args) => {
      const win = getWindow()
      const frame = event.senderFrame
      if (!win || win.isDestroyed() || win.webContents !== event.sender || !frame ||
          frame !== event.sender.mainFrame || frame.url.split('#')[0] !== url) throw Error('无效的客户端操作')
      return fn(...args)
    })
  }
  const owner = () => mainWindow
  const widget = () => miniWindow
  const publish = value => { state = cleanState(value); send(miniWindow, 'state', state) }
  mainWindow.webContents.on('render-process-gone', () => publish(null))
  handle('set-visible', owner, home, value => setVisible(value))
  handle('get-visible', owner, home, enabled)
  handle('get-placement', owner, home, () => placed)
  handle('publish', owner, home, publish)
  handle('get-state', widget, miniURL, () => state)
  handle('command', widget, miniURL, (action, key) => {
    if (action === 'restore') { restore(); return }
    if (!state || key !== state.key || !actions.has(action) || (action === 'favorite' && !state.canFavorite)) return
    send(mainWindow, 'command', action, key)
  })
  handle('drag', widget, miniURL, phase => {
    if (!currentBounds || !loaded) return
    if (phase === 'start' && !drag) {
      currentBounds = miniWindow.getBounds()
      const start = { ...screen.getCursorScreenPoint() }
      clearStartupDock()
      drag = { start, offset: { x: start.x - currentBounds.x, y: start.y - currentBounds.y },
        previousDock: docked, previousFloat: currentBounds, active: false }
    } else if (phase === 'move' && drag) {
      dragTo(screen.getCursorScreenPoint())
    } else if (phase === 'end' && drag) {
      dragTo(screen.getCursorScreenPoint())
      const finished = drag
      drag = undefined
      if (!finished.active) return reconcileDock()
      preferDock = positionValid(finished.anchor)
      if (preferDock) anchor = finished.anchor
      if (!docked) floating = currentBounds
      recovering = preferDock && !docked
      savePosition()
    } else if (phase === 'cancel' && drag) {
      const { active, previousDock, previousFloat } = drag
      drag = undefined
      if (!active) return reconcileDock()
      if (previousDock) {
        if (!onPrimaryDisplay(previousDock)) return retreat()
        docked = previousDock
        setPlaced(true)
        if (!layout) {
          if (!showAt(previousDock)) retreat()
        } else reconcileDock()
      } else {
        undock(previousFloat)
        recovering = preferDock
      }
    } else if (!drag && (phase === 'left' || phase === 'right')) {
      const x = currentBounds.x + (phase === 'left' ? -32 : 32)
      if (docked) {
        const target = { ...docked, x }
        if (!canRemainDocked(layout, target)) return
        if (dock(target)) anchor = (target.x - layout.bar.x) / layout.bar.width
        else return retreat()
      } else {
        clearStartupDock()
        preferDock = false
        recovering = false
        undock({ ...currentBounds, x })
        floating = currentBounds
      }
      savePosition()
    }
  })
  return { restore, start: () => savedEnabled ? setVisible(true) : Promise.resolve(false) }
}

module.exports = { createWindowsShell }
