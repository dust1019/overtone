'use strict'

const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const test = require('node:test')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { setTimeout: wait } = require('node:timers/promises')
const { createWindowsShell } = require('./windows-shell.cjs')
const { taskbarLayout, taskbarPlacement, dockTarget } = require('./taskbar-layout.cjs')

const home = 'overtone://app/'
const miniURL = home + 'mini-player.html'

function fixture({ positionFile, dockGrace = 30, startupDockWait = 30, failProbe = false, clampDock = false, roundDock = false } = {}) {
  const windows = []
  const listeners = new Map()
  class Win extends EventEmitter {
    constructor(options) {
      super()
      this.options = options
      this.visible = options.show !== false
      this.skip = options.skipTaskbar === true
      this.messages = []
      this.visibleFrames = []
      this.moves = []
      this.raised = 0
      this.showCalls = 0
      this.bounds = Object.fromEntries(['x', 'y', 'width', 'height'].map(k => [k, options[k]]))
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: { url: options.url }, isDestroyed: () => this.destroyed,
        send: (...msg) => this.messages.push(msg),
      })
      windows.push(this)
    }
    async loadURL(url) { this.webContents.mainFrame.url = url; if (this.failLoad) throw Error('fixture load failed') }
    isVisible() { return this.visible }
    isDestroyed() { return this.destroyed === true }
    isMinimized() { return this.minimized === true }
    isFocused() { return this.focused === true }
    setSkipTaskbar(value) { this.skip = value }
    setBounds(bounds) {
      this.moves.push(bounds)
      this.bounds = bounds.y < 1032 ? bounds : clampDock ? { ...bounds, y: 992 }
        : roundDock ? { ...bounds, width: bounds.width + 1 } : bounds
    }
    getBounds() { return this.bounds }
    getNativeWindowHandle() { const handle = Buffer.alloc(8); handle.writeBigUInt64LE(65542n); return handle }
    setAlwaysOnTop(value, level) { this.top = { value, level } }
    moveTop() { this.raised++ }
    show() { this.showCalls++; this.visible = true }
    showInactive() { this.visibleFrames.push(this.bounds); this.show() }
    hide() { this.visible = false; this.focused = false }
    focus() { this.focused = true }
    minimize() { this.minimized = true; this.focused = false }
    restore() { this.minimized = false }
    close() {
      const event = { preventDefault() { this.prevented = true } }
      this.emit('close', event)
      if (!event.prevented) this.destroy()
    }
    destroy() { this.destroyed = true; this.hide(); this.emit('closed') }
  }
  let tray
  class Tray extends EventEmitter {
    constructor() { super(); tray = this }
    setToolTip() {}
    setContextMenu(menu) { this.menu = menu }
    destroy() { this.destroyed = true }
  }
  const app = new EventEmitter()
  app.quit = () => {
    app.emit('before-quit')
    for (const win of windows) if (!win.isDestroyed()) win.close()
    app.emit('will-quit')
  }
  const screen = new EventEmitter()
  const bounds = { x: 0, y: 0, width: 1920, height: 1080 }
  const display = { bounds, workArea: { ...bounds, height: 1032 } }
  screen.getPrimaryDisplay = () => display
  screen.screenToDipRect = (_window, rect) => rect
  const pointer = { x: 0, y: 1055 }
  screen.getCursorScreenPoint = () => pointer
  let sample = { bar: { x: 0, y: 1032, width: 1920, height: 48 },
    start: { x: 600, y: 1032, width: 48, height: 48 },
    tray: { x: 1650, y: 1032, width: 200, height: 48 },
    occupied: [{ x: 650, y: 1032, width: 380, height: 48 }] }
  let inspect, observedHandle, stopped = 0
  const main = new Win({ url: home })
  const shell = createWindowsShell({ app, BrowserWindow: Win, Tray, Menu: { buildFromTemplate: items => items }, screen,
    ipcMain: { handle: (name, fn) => listeners.set(name, fn) }, mainWindow: main, home, miniURL, icon: 'overtone.ico',
    webPreferences: { sandbox: true, preload: 'preload.cjs' }, lockWindow: (win, url) => { win.lockedURL = url }, positionFile, dockGrace, startupDockWait,
    observeTaskbar: (listener, handle) => {
      observedHandle = handle
      if (failProbe) throw Error('synthetic probe failure')
      inspect = listener
      inspect(sample)
      return () => { inspect = undefined; stopped++ }
    } })
  const call = (win, method, ...args) => listeners.get('overtone:taskbar:' + method)({ sender: win.webContents, senderFrame: win.webContents.mainFrame }, ...args)
  return { main, shell, screen, display, windows, tray, listeners, call, pointer, stopCount: () => stopped,
    handle: () => observedHandle, sample: () => sample, report: next => { sample = next; inspect?.(next) } }
}

test('minimize keeps taskbar entry, close hides only main, tray restores, and tray exit destroys both', async () => {
  const { main, windows, tray, shell, call } = fixture()
  assert.equal(call(main, 'get-visible'), false)
  assert.equal(await call(main, 'set-visible', true), true)
  const widget = windows[1]
  assert.equal(widget.options.skipTaskbar, true)
  assert.equal(widget.options.parent, undefined)
  assert.equal(widget.lockedURL, miniURL)
  assert.deepEqual(widget.top, { value: true, level: 'screen-saver' })

  main.minimize()
  assert.equal(main.skip, false)
  assert.equal(call(main, 'get-visible'), true)
  tray.emit('click')
  assert.equal(main.isMinimized(), false)
  main.close()
  assert.equal(main.isDestroyed(), false)
  assert.equal(main.isVisible(), false)
  assert.equal(main.skip, true)
  assert.equal(widget.isVisible(), true)

  call(widget, 'command', 'restore')
  assert.equal(main.isVisible(), true)
  assert.equal(main.focused, true)
  assert.equal(main.skip, false)
  assert.equal(widget.raised, 0) // The tray doesn't restack the mini.
  tray.menu.find(item => item.label === '退出').click()
  assert.equal(main.isDestroyed(), true)
  assert.equal(widget.isDestroyed(), true)
  assert.equal(tray.destroyed, true)
})

test('only the main switch hides the mini without quitting and it can be opened again', async () => {
  const { main, windows, call } = fixture()
  await call(main, 'set-visible', true)
  call(windows[1], 'command', 'hide')
  assert.equal(call(main, 'get-visible'), true)
  await call(main, 'set-visible', false)
  assert.deepEqual(main.messages.at(-1), ['overtone:taskbar:visibility', false])
  assert.equal(main.isDestroyed(), false)
  assert.equal(await call(main, 'set-visible', true), true)
  assert.equal(windows.length, 3)
  assert.equal(await call(main, 'set-visible', false), false)
  assert.equal(call(main, 'get-visible'), false)
  assert.equal(windows[2].isDestroyed(), true)
})

test('the widget gets only playback state and sends recognized commands for the current track', async () => {
  const { main, windows, call, listeners } = fixture()
  call(main, 'publish', { key: 'one', title: '旅行路上', artUrl: '/api/v1/tracks/one/art?revision=1', playing: true, canFavorite: true,
    mediaSource: 'nas', lossless: true })
  await call(main, 'set-visible', true)
  const widget = windows[1]
  assert.equal(call(widget, 'get-state').title, '旅行路上')
  assert.equal(call(widget, 'get-state').artUrl, '/api/v1/tracks/one/art?revision=1')
  assert.equal(call(widget, 'get-state').mediaSource, 'nas')
  assert.equal(call(widget, 'get-state').lossless, true)
  main.close()
  for (const action of ['previous', 'toggle', 'next', 'favorite']) {
    call(widget, 'command', action, 'one')
    assert.deepEqual(main.messages.at(-1), ['overtone:taskbar:command', action, 'one'])
  }
  const count = main.messages.length
  call(widget, 'command', 'exit', 'one')
  call(widget, 'command', 'next', 'expired')
  call(main, 'publish', { key: 'two', artUrl: '//example.test/art', mediaSource: 'network', lossless: true })
  call(widget, 'command', 'favorite', 'two')
  assert.equal(main.messages.length, count)
  assert.equal(widget.messages.at(-1)[1].artUrl, '')
  assert.equal(call(widget, 'get-state').mediaSource, 'network')
  assert.equal(call(widget, 'get-state').lossless, false)
  assert.throws(() => call(widget, 'publish', null), /无效/)
  assert.throws(() => call(main, 'get-state'), /无效/)
  assert.throws(() => listeners.get('overtone:taskbar:get-state')({ sender: widget.webContents, senderFrame: { url: miniURL } }), /无效/)
  main.webContents.emit('render-process-gone')
  assert.equal(call(widget, 'get-state'), null)
})

test('a missing taskbar never ejects the widget, only confirmed occupancy changes its position', async () => {
  const { main, windows, call, sample, report, stopCount } = fixture()
  await call(main, 'set-visible', true)
  const widget = windows[1]
  const docked = { x: 204, y: 1036, width: 388, height: 40 }
  assert.deepEqual(widget.bounds, docked)
  const layout = sample()
  report(null)
  assert.equal(widget.isVisible(), true)
  assert.deepEqual(widget.bounds, docked)
  report(layout)
  await wait(45)
  assert.deepEqual(widget.bounds, docked)
  report(null)
  await wait(45)
  assert.equal(call(main, 'get-visible'), true)
  assert.equal(call(main, 'get-placement'), true)
  assert.equal(widget.isVisible(), true)
  assert.deepEqual(widget.bounds, docked)
  report(layout)
  report(layout)
  assert.equal(widget.moves.length, 1)
  assert.equal(widget.showCalls, 1)
  assert.equal(windows.length, 2)
  const reflow = { ...layout, occupied: [...layout.occupied, { ...layout.start, x: 180, width: 150 }] }
  const crowded = { ...layout, occupied: [{ ...layout.start, x: 15, width: 1550 }] }
  for (const transient of [crowded, reflow, layout, reflow, null, layout]) report(transient)
  assert.deepEqual(widget.bounds, docked)
  assert.equal(widget.moves.length, 1)
  report(reflow)
  report(reflow)
  assert.equal(call(main, 'get-placement'), true)
  assert.equal(widget.bounds.x, 1038)
  for (let i = 0; i < 4; i++) report(crowded)
  assert.equal(call(main, 'get-placement'), true)
  report(crowded)
  assert.equal(call(main, 'get-placement'), false)
  assert.deepEqual(widget.bounds, { x: 1038, y: 992, width: 388, height: 40 })
  report(layout)
  assert.equal(call(main, 'get-placement'), false)
  report(layout)
  assert.deepEqual(widget.bounds, docked)
  assert.equal(widget.showCalls, 1)
  await call(main, 'set-visible', false)
  assert.equal(stopCount(), 1)
})

test('grip can cancel, float, snap on approach and commit without releasing inside the slot', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskbar-grip-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const positionFile = path.join(temp, 'position.json')
  const { main, windows, pointer, call } = fixture({ positionFile })
  await call(main, 'set-visible', true)
  const widget = windows[1]
  const beforeDrag = fs.readFileSync(positionFile, 'utf8')
  Object.assign(pointer, { x: 215, y: 1055 })
  call(widget, 'drag', 'start')
  Object.assign(pointer, { x: 370, y: 680 })
  call(widget, 'drag', 'move')
  assert.deepEqual(widget.bounds, { x: 359, y: 661, width: 388, height: 40 })
  call(widget, 'drag', 'cancel')
  assert.equal(widget.bounds.x, 204)
  assert.equal(fs.readFileSync(positionFile, 'utf8'), beforeDrag)
  Object.assign(pointer, { x: 215, y: 1055 })
  call(widget, 'drag', 'start')
  Object.assign(pointer, { x: 370, y: 680 })
  call(widget, 'drag', 'move')
  call(widget, 'drag', 'end')
  assert.equal(call(main, 'get-placement'), false)
  assert.equal(fs.existsSync(positionFile), true)
  const reopenedFloat = fixture({ positionFile })
  await reopenedFloat.call(reopenedFloat.main, 'set-visible', true)
  assert.equal(reopenedFloat.call(reopenedFloat.main, 'get-placement'), false)
  assert.deepEqual(reopenedFloat.windows[1].bounds, { x: 359, y: 661, width: 388, height: 40 })

  call(widget, 'drag', 'start')
  Object.assign(pointer, { x: 255, y: 1005 })
  call(widget, 'drag', 'move')
  assert.equal(windows.length, 2)
  assert.equal(call(main, 'get-placement'), true)
  assert.deepEqual(widget.bounds, { x: 204, y: 1036, width: 388, height: 40 })
  assert.equal(JSON.parse(fs.readFileSync(positionFile)).mode, 'float')
  const moves = widget.moves.length
  call(widget, 'drag', 'end')
  assert.equal(call(main, 'get-placement'), true)
  assert.equal(widget.moves.length, moves)
  assert.equal(widget.showCalls, 1)
  assert.equal(JSON.parse(fs.readFileSync(positionFile)).anchor, 204 / 1920)
  const restarted = fixture({ positionFile })
  await restarted.call(restarted.main, 'set-visible', true)
  assert.equal(restarted.windows[1].bounds.x, 204)
  assert.equal(restarted.call(restarted.main, 'get-placement'), true)
})

test('short slots, missing probes, and OS positioning refusals cannot shrink or hide the mini player', async () => {
  const existing = fixture()
  const layout = existing.sample()
  assert.equal(taskbarPlacement({ bar: layout.bar, start: layout.start, spans: [[258, 592]] }), null)
  const converted = taskbarLayout(layout, existing.screen)
  const offset = { x: 10, y: 20 }
  assert.equal(dockTarget(converted, { x: 690, y: 1040 }, offset).x, 1038)
  assert.equal(dockTarget(converted, { x: 1800, y: 1022 }, offset).x, 1254)
  assert.equal(dockTarget(converted, { x: -1, y: 1040 }, offset), null)
  assert.equal(dockTarget(converted, { x: 1920, y: 1040 }, offset), null)
  existing.report({ ...layout, occupied: [{ ...layout.start, x: 15, width: 1550 }] })
  for (const session of [existing, fixture({ failProbe: true }), fixture({ clampDock: true })]) {
    await session.call(session.main, 'set-visible', true)
    if (!session.windows[1].isVisible()) await wait(45)
    assert.equal(session.call(session.main, 'get-placement'), false)
    assert.equal(session.windows[1].isVisible(), true)
    assert.equal(session.windows[1].bounds.width, 388)
    assert.equal(session.windows[1].bounds.height, 40)
  }
})

test('starts an enabled player at its dock without showing a floating frame first and respects explicitly turning it off', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskbar-start-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const positionFile = path.join(temp, 'position.json')
  fs.writeFileSync(positionFile, JSON.stringify({ mode: 'float', enabled: true, floating: { x: 350, y: 640 } }))
  const { call, main, shell, windows, sample, report } = fixture({ positionFile, startupDockWait: 200 })
  const geometry = sample()
  report(null)
  assert.equal(await shell.start(), true)
  assert.equal(windows[1].isVisible(), false)
  assert.deepEqual(windows[1].visibleFrames, [])
  report(geometry)
  assert.deepEqual(windows[1].visibleFrames, [{ x: 204, y: 1036, width: 388, height: 40 }])
  await call(main, 'set-visible', false)
  const restart = fixture({ positionFile })
  assert.equal(await restart.shell.start(), false)
  assert.equal(restart.windows.length, 1)
})

test('restoring from the tray keeps the mini in a verified taskbar slot through reflow', async () => {
  const { main, windows, tray, call, sample, report, screen } = fixture({ dockGrace: 200 })
  await call(main, 'set-visible', true)
  const widget = windows[1]
  main.close()
  tray.emit('click')
  assert.equal(main.focused, true)
  assert.equal(widget.raised, 0)
  screen.emit('display-metrics-changed')
  assert.equal(widget.isVisible(), true)
  assert.deepEqual(widget.bounds, { x: 204, y: 1036, width: 388, height: 40 })
  const layout = sample()
  report({ ...layout, occupied: [...layout.occupied, { x: 180, y: 1032, width: 150, height: 48 }] })
  assert.equal(widget.bounds.x, 204)
  report(sample())
  assert.deepEqual(widget.bounds, { x: 1038, y: 1036, width: 388, height: 40 })
  assert.equal(widget.raised, 0)
  assert.equal(call(main, 'get-placement'), true)
  assert.equal(widget.visibleFrames.length, 1)
})

test('one DIP of Windows rounding does not eject a valid dock position', async () => {
  const fixtureWindows = fixture({ roundDock: true })
  await fixtureWindows.call(fixtureWindows.main, 'set-visible', true)
  fixtureWindows.report(fixtureWindows.sample())
  assert.equal(fixtureWindows.call(fixtureWindows.main, 'get-placement'), true)
  assert.equal(fixtureWindows.windows[1].bounds.y, 1036)
})

test('scales physical coordinates before checking room, requires start and tray, and rejects a slid-off row', () => {
  const { screen, sample } = fixture()
  const base = sample()
  const mapRect = (obj, scale) => Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, v * scale]))
  const scaled = { bar: mapRect(base.bar, 1.5), start: mapRect(base.start, 1.5), tray: mapRect(base.tray, 1.5),
    occupied: base.occupied.map(rect => mapRect(rect, 1.5)) }
  screen.screenToDipRect = (_window, r) => Object.fromEntries(Object.entries(mapRect(r, 1 / 1.5)).map(([k, v]) => [k, Math.round(v)]))
  assert.deepEqual(taskbarPlacement(taskbarLayout(scaled, screen)), { x: 204, y: 1036, width: 388, height: 40 })
  assert.equal(taskbarLayout({ ...scaled, tray: null }, screen), null)
  assert.equal(taskbarLayout({ ...scaled, bar: { ...scaled.bar, y: scaled.bar.y + 56 } }, screen), null)
})

test('Explorer stacking changes restore the existing mini without focusing it, showing main, or moving either window', async () => {
  const f = fixture()
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  const target = { ...widget.getBounds() }
  f.main.close()
  f.report(f.sample())
  assert.equal(widget.raised, 0)
  assert.equal(f.handle(), '65542')
  f.report({ ...f.sample(), covered: true })
  assert.equal(widget.raised, 1)
  assert.equal(f.main.isVisible(), false)
  assert.equal(widget.focused, undefined)
  assert.equal(widget.isVisible(), true)
  assert.deepEqual(widget.getBounds(), target)
  assert.equal(widget.visibleFrames.length, 1)
  widget.bounds = { ...target, y: 990 } // The OS moved an existing overlay, so don't trust cached bounds.
  f.report({ ...f.sample(), covered: false })
  assert.deepEqual(widget.getBounds(), target)
  widget.bounds = { ...target, y: 992 }
  f.report(null)
  assert.deepEqual(widget.getBounds(), target)
  assert.equal(widget.showCalls, 1)
})

test('a postponed startup probe can recover after fallback without rewriting the preferred placement', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskbar-recovery-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const positionFile = path.join(temp, 'position.json')
  fs.writeFileSync(positionFile, JSON.stringify({ mode: 'dock', enabled: true }))
  const f = fixture({ positionFile })
  const geometry = f.sample()
  f.report(null)
  await f.shell.start()
  assert.deepEqual(f.windows[1].visibleFrames, [])
  await wait(45)
  assert.equal(f.windows[1].isVisible(), true)
  assert.equal(f.call(f.main, 'get-placement'), false)
  assert.equal(JSON.parse(fs.readFileSync(positionFile)).mode, 'dock')
  f.report(geometry)
  f.report(null)
  f.report(geometry)
  assert.equal(f.call(f.main, 'get-placement'), false)
  f.report(geometry)
  assert.equal(f.call(f.main, 'get-placement'), true)
})

test('restarted widget honors an intentional desk position even when geometry is immediately available', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskbar-explicit-float-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const positionFile = path.join(temp, 'position.json')
  fs.writeFileSync(positionFile, JSON.stringify({ mode: 'float', dockPreference: 1, enabled: true, floating: { x: 350, y: 640 } }))
  const f = fixture({ positionFile })
  await f.shell.start()
  for (let i = 0; i < 3; i++) f.report(f.sample())
  assert.deepEqual(f.windows[1].getBounds(), { x: 350, y: 640, width: 388, height: 40 })
  assert.equal(f.call(f.main, 'get-placement'), false)
})

test('native guard stays independent of layout, tray clicks and floating playback', async () => {
  const f = fixture()
  const sample = { ...f.sample(), nativeGuard: true }
  f.report(sample)
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  const bounds = { ...widget.getBounds() }
  const mainShows = f.main.showCalls
  for (let attempt = 0; attempt < 20; attempt++) {
    f.report({ ...sample, covered: true })
    f.tray.emit('click')
  }
  assert.equal(f.main.showCalls, mainShows)
  assert.equal(widget.showCalls, 1)
  assert.equal(widget.raised, 0)
  assert.equal(widget.moves.length, 1)
  assert.deepEqual(widget.getBounds(), bounds)
  f.report({ nativeGuard: true, covered: true })
  await wait(45)
  assert.equal(f.call(f.main, 'get-placement'), true)
  assert.equal(widget.raised, 0)
  Object.assign(f.pointer, { x: bounds.x + 11, y: bounds.y + 14 })
  f.call(widget, 'drag', 'start')
  Object.assign(f.pointer, { x: 360, y: 650 })
  f.call(widget, 'drag', 'move')
  f.call(widget, 'drag', 'end')
  f.report({ ...sample, covered: true })
  assert.equal(f.call(f.main, 'get-placement'), false)
  assert.equal(widget.raised, 0)
  f.report({ covered: true, nativeGuard: false }) // No Explorer geometry, fallback still works.
  assert.equal(widget.raised, 1)
  widget.top = { value: false }
  widget.emit('always-on-top-changed', {}, false)
  assert.deepEqual(widget.top, { value: true, level: 'screen-saver' })
  assert.equal(widget.showCalls, 1)
  assert.equal(widget.focused, undefined)
})

test('edge hysteresis works above and below the desktop regardless of grip height', () => {
  const offset = { x: 12, y: 20 }
  const { screen, sample } = fixture()
  const bottom = taskbarLayout(sample(), screen)
  const top = { ...bottom, bar: { ...bottom.bar, y: 0 } }
  for (const [layout, direction, center] of [[bottom, -1, 1012], [top, 1, 68]]) {
    const snap = (distance, latched) => dockTarget(layout, { x: 140, y: center + direction * distance }, offset,
      latched ? taskbarPlacement(layout) : undefined)
    assert.equal(snap(49), null)
    assert.equal(snap(48).x, 128)
    assert.equal(snap(80, true).x, 128)
    assert.equal(snap(81, true), null)
    assert.equal(dockTarget(layout, { x: 140, y: center + 48 * direction - 18 }, { ...offset, y: 2 }).x, 128)
  }
})

test('a horizontal slide and jitter do not briefly undock, even with a lost probe on release', async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'taskbar-slide-'))
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }))
  const positionFile = path.join(temp, 'position.json')
  const f = fixture({ positionFile })
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  const drag = phase => f.call(widget, 'drag', phase)
  Object.assign(f.pointer, { x: 216, y: 1056 })
  drag('start')
  Object.assign(f.pointer, { x: 120, y: 1055 })
  drag('move')
  assert.equal(widget.bounds.x, 108)
  for (const y of [970, 945, 965, 940, 945]) {
    f.pointer.y = y
    drag('move')
  }
  assert.equal(widget.moves.length, 2)
  f.report(null)
  await wait(45)
  drag('end')
  assert.equal(f.call(f.main, 'get-placement'), true)
  assert.equal(JSON.parse(fs.readFileSync(positionFile)).anchor, 108 / 1920)
  assert.equal(widget.moves.every(bounds => bounds.y === 1036), true)
  assert.equal(f.main.messages.some(([key, value]) => key.endsWith(':placement') && !value), false)
  assert.equal(widget.showCalls, 1)
})

test('snapping can be cancelled, or pulled free without snapping back on short reversals', async () => {
  const f = fixture()
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  const drag = (phase, x, y) => {
    Object.assign(f.pointer, { x, y })
    f.call(widget, 'drag', phase)
  }
  drag('start', 216, 1056)
  drag('end', 650, 750)
  const before = widget.getBounds()
  drag('start', 650, 750)
  drag('move', 670, 1004)
  assert.equal(f.call(f.main, 'get-placement'), true)
  assert.equal(widget.bounds.x, 1038)
  drag('cancel', 670, 1004)
  assert.deepEqual(widget.bounds, before)
  assert.equal(f.call(f.main, 'get-placement'), false)
  drag('start', 650, 750)
  drag('move', 670, 1004)
  drag('move', 670, 931)
  assert.equal(f.call(f.main, 'get-placement'), false)
  drag('end', 670, 950)
  assert.equal(f.call(f.main, 'get-placement'), false)
  assert.equal(widget.bounds.y, 930)
  drag('start', 670, 950)
  drag('end', 670, 990)
  assert.equal(f.call(f.main, 'get-placement'), true)
  assert.equal(widget.bounds.y, 1036)
})

test('release near an unsampled taskbar is remembered without covering unknown buttons', async () => {
  const f = fixture()
  const layout = f.sample()
  f.report(null)
  await f.call(f.main, 'set-visible', true)
  await wait(45)
  const widget = f.windows[1]
  Object.assign(f.pointer, { x: widget.bounds.x + 8, y: widget.bounds.y + 20 })
  f.call(widget, 'drag', 'start')
  Object.assign(f.pointer, { x: 60, y: 1005 })
  f.call(widget, 'drag', 'end')
  assert.equal(f.call(f.main, 'get-placement'), false)
  assert.ok(widget.bounds.y + widget.bounds.height <= 1032)
  f.report(layout)
  f.report(layout)
  assert.equal(f.call(f.main, 'get-placement'), true)
  assert.deepEqual(widget.bounds, { x: 52, y: 1036, width: 388, height: 40 })
})

test('work area changes keep the dock; removing the display still keeps the player visible', async () => {
  const f = fixture()
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  f.display.workArea = f.display.bounds
  f.screen.emit('display-metrics-changed')
  f.report(null)
  await wait(45)
  assert.equal(f.call(f.main, 'get-placement'), true)
  assert.equal(widget.bounds.y, 1036)
  f.display.bounds = { x: 0, y: 0, width: 1366, height: 768 }
  f.display.workArea = { ...f.display.bounds, height: 720 }
  f.screen.emit('display-removed')
  assert.equal(f.call(f.main, 'get-placement'), false)
  assert.ok(widget.bounds.y + widget.bounds.height <= 720)
  assert.equal(widget.showCalls, 1)
})

test('jitter at the midpoint between two gaps does not move the widget across the taskbar', async () => {
  const f = fixture()
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  Object.assign(f.pointer, { x: 216, y: 1056 })
  f.call(widget, 'drag', 'start')
  for (const x of [633, 634, 633, 634]) {
    f.pointer.x = x
    f.call(widget, 'drag', 'move')
    assert.equal(widget.bounds.x, 204)
  }
  f.pointer.x = 660
  f.call(widget, 'drag', 'move')
  assert.equal(widget.bounds.x, 1038)
  f.pointer.x = 632
  f.call(widget, 'drag', 'end')
  assert.equal(widget.bounds.x, 1038)
  assert.equal(widget.moves.length, 2)
})

test('cancelling after a display removal cannot restore a dock off screen', async () => {
  const f = fixture()
  await f.call(f.main, 'set-visible', true)
  const widget = f.windows[1]
  Object.assign(f.pointer, { x: 216, y: 1056 })
  f.call(widget, 'drag', 'start')
  Object.assign(f.pointer, { x: 320, y: 640 })
  f.call(widget, 'drag', 'move')
  f.display.bounds = { x: 0, y: 0, width: 1366, height: 768 }
  f.display.workArea = { ...f.display.bounds, height: 720 }
  f.screen.emit('display-removed')
  f.call(widget, 'drag', 'cancel')
  assert.equal(f.call(f.main, 'get-placement'), false)
  assert.ok(widget.bounds.y + widget.bounds.height <= 720)
})

test('unchanged samples cannot retrigger an OS positioning refusal', async () => {
  const f = fixture({ clampDock: true })
  await f.call(f.main, 'set-visible', true)
  await wait(45)
  const widget = f.windows[1]
  const before = widget.getBounds()
  const count = widget.moves.length
  for (let i = 0; i < 10; i++) f.report(f.sample())
  assert.equal(widget.moves.length, count)
  assert.deepEqual(widget.getBounds(), before)
  assert.equal(widget.showCalls, 1)
})

test('stable taskbar height changes center the existing dock in the new row', async () => {
  const f = fixture()
  await f.call(f.main, 'set-visible', true)
  const sample = f.sample()
  const taller = { ...sample, bar: { ...sample.bar, y: 1016, height: 64 } }
  f.screen.emit('display-metrics-changed')
  f.report(taller)
  assert.equal(f.windows[1].bounds.y, 1036)
  f.report(taller)
  assert.equal(f.windows[1].bounds.y, 1028)
})
