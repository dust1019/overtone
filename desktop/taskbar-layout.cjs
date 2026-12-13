'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')
const { createInterface } = require('node:readline')

const SIZE = Object.freeze({ width: 388, height: 40 })
const PADDING = 8
const coords = ['x', 'y', 'width', 'height']
const valid = r => r && coords.every(k => Number.isSafeInteger(r[k]) && Math.abs(r[k]) < 100000) && r.width > 0 && r.height > 0
const right = r => r.x + r.width
const bottom = r => r.y + r.height
const intersects = (a, b) => right(a) > b.x && right(b) > a.x && bottom(a) > b.y && bottom(b) > a.y
const positionValid = value => Number.isFinite(value) && value >= 0 && value <= 1
const fixedBounds = (x, y) => ({ x: Math.round(x), y: Math.round(y), ...SIZE })

function taskbarLayout(sample, screen) {
  if (!sample || !Array.isArray(sample.occupied) || sample.occupied.length > 750) return null
  // UI Automation rectangles use physical pixels; Electron uses display-independent pixels.
  const convert = r => {
    if (!r || !coords.every(k => Number.isFinite(r[k]) && Math.abs(r[k]) < 100000)) return null
    const physical = { x: Math.floor(r.x), y: Math.floor(r.y), width: Math.ceil(r.x + r.width) - Math.floor(r.x),
      height: Math.ceil(r.y + r.height) - Math.floor(r.y) }
    return valid(physical) ? screen.screenToDipRect(null, physical) : null
  }
  const bar = convert(sample.bar), start = convert(sample.start), tray = convert(sample.tray)
  const display = screen.getPrimaryDisplay().bounds
  if (!valid(bar) || !valid(start) || !valid(tray) || !valid(display) || bar.height < 32 || bar.height > 128 ||
      bar.width < SIZE.width || bar.x < display.x - 1 || right(bar) > right(display) + 1 ||
      bar.y < display.y - 1 || bottom(bar) > bottom(display) + 1 ||
      tray.x < right(start) || !intersects(bar, start) || !intersects(bar, tray)) return null
  const occupied = sample.occupied.map(convert)
  if (occupied.some(r => !valid(r))) return null
  // Protect the whole tray, even if Explorer supplies only a tray icon as a landmark.
  const end = Math.min(right(bar), right(display), tray.x - PADDING)
  let cursor = Math.max(bar.x, display.x) + PADDING
  const spans = []
  for (const r of [...occupied, start].filter(rect => intersects(bar, rect)).sort((a, b) => a.x - b.x)) {
    if (r.x - PADDING >= end) break
    if (r.x - PADDING - cursor >= SIZE.width) spans.push([cursor, r.x - PADDING])
    cursor = Math.max(cursor, right(r) + PADDING)
  }
  if (end - cursor >= SIZE.width) spans.push([cursor, end])
  return { bar, start, spans }
}

function taskbarPlacement(layout, anchor, pointerX) {
  if (!layout?.spans.length || layout.bar.height < SIZE.height) return null
  const { bar, start } = layout
  const spans = layout.spans.filter(([first, last]) => last - first >= SIZE.width)
  if (!spans.length) return null
  const y = bar.y + Math.floor((bar.height - SIZE.height) / 2)
  const preferred = Number.isFinite(pointerX) ? pointerX : positionValid(anchor) ? bar.x + bar.width * anchor : null
  if (preferred === null) {
    const left = spans.filter(([, end]) => end <= start.x).at(-1)
    const [first, last] = left ?? spans.reduce((a, b) => b[1] - b[0] > a[1] - a[0] ? b : a)
    return fixedBounds(left ? last - SIZE.width : first, y)
  }
  const choices = spans.map(([first, last]) => {
    const x = Math.max(first, Math.min(last - SIZE.width, preferred))
    return fixedBounds(x, y)
  })
  return choices.reduce((a, b) => Math.abs(b.x - preferred) < Math.abs(a.x - preferred) ? b : a)
}

function canRemainDocked(layout, bounds, tolerance = 0) {
  return Boolean(bounds && layout && layout.bar.height >= SIZE.height &&
    Math.abs(bounds.width - SIZE.width) <= tolerance && Math.abs(bounds.height - SIZE.height) <= tolerance &&
    bounds.y >= layout.bar.y - tolerance && bottom(bounds) <= bottom(layout.bar) + tolerance &&
    layout.spans.some(([a, b]) => bounds.x >= a - tolerance && right(bounds) <= b + tolerance))
}

function nearTaskbar(bar, cursor, offset, snapped) {
  if (!bar || cursor.x < bar.x || cursor.x >= right(bar)) return false
  // Measure the free-moving widget, before work-area clamping or snapping.
  const top = cursor.y - offset.y
  const distance = Math.max(bar.y - top - SIZE.height, top - bottom(bar))
  return distance <= (snapped ? 80 : 48)
}

function dockTarget(layout, cursor, offset, docked) {
  if (!nearTaskbar(layout?.bar, cursor, offset, docked)) return null
  // The grip can cross an icon or the tray. Only the final bounds need a free slot.
  const x = cursor.x - offset.x
  const target = taskbarPlacement(layout, null, x)
  if (!target || !docked) return target
  // Keep the current gap through small reversals over a group of icons.
  const span = layout.spans.find(([a, b]) => docked.x >= a && right(docked) <= b)
  if (span) {
    const held = Math.max(span[0], Math.min(span[1] - SIZE.width, x))
    if (Math.abs(held - x) <= Math.abs(target.x - x) + 32) return fixedBounds(held, target.y)
  }
  return target
}

function floatBounds(screen, origin, cursor, bar) {
  const display = screen.getPrimaryDisplay()
  const point = cursor ?? (origin && { x: origin.x + SIZE.width / 2, y: origin.y + SIZE.height / 2 })
  const closest = point ? (screen.getDisplayNearestPoint?.(point) ?? display) : display
  const area = { ...(closest.workArea ?? closest.bounds) }
  // A revealed auto-hide taskbar may not be deducted from the reported work area.
  if (bar && intersects(area, bar)) {
    if (bottom(bar) >= bottom(area) - 1 && bar.y > area.y) area.height = bar.y - area.y
    else if (bar.y <= area.y + 1 && bottom(bar) < bottom(area)) {
      area.height -= bottom(bar) - area.y
      area.y = bottom(bar)
    }
  }
  const preferred = origin ?? { x: right(area) - SIZE.width - 36, y: bottom(area) - SIZE.height - 72 }
  const x = Math.max(area.x, Math.min(right(area) - SIZE.width, preferred.x))
  const y = Math.max(area.y, Math.min(bottom(area) - SIZE.height, preferred.y))
  return fixedBounds(x, y)
}

function watchTaskbar(onLayout, widgetHandle) {
  const command = Buffer.from(fs.readFileSync(path.join(__dirname, 'taskbar-probe.ps1'), 'utf8'), 'utf16le').toString('base64')
  const exe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  let child, timer, startup, stopped = false
  const later = (fn, delay) => { timer = setTimeout(fn, delay); timer.unref() }
  function launch() {
    if (stopped) return
    const worker = spawn(exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-MTA', '-EncodedCommand', command],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        env: { ...process.env, OVERTONE_TASKBAR_WIDGET: /^\d{1,20}$/.test(widgetHandle) ? widgetHandle : '',
          OVERTONE_TASKBAR_OWNER_PID: String(process.pid),
          OVERTONE_TASKBAR_GUARD: path.join(__dirname, 'taskbar-guard.cs') } })
    child = worker
    const lines = createInterface({ input: worker.stdout, crlfDelay: Infinity })
    let requested = false
    function fail() {
      if (child !== worker) return
      child = undefined
      clearTimeout(timer)
      clearTimeout(startup)
      lines.close()
      worker.kill()
      if (!stopped) { onLayout(null); later(launch, 2500) }
    }
    function poll(first = false) {
      if (child !== worker || stopped) return
      requested = true
      startup = setTimeout(fail, first ? 8500 : 1600)
      startup.unref()
      worker.stdin.write('sample\n')
    }
    worker.on('error', fail)
    worker.on('exit', fail)
    worker.stdin.on('error', fail)
    lines.on('line', line => {
      if (child !== worker || !requested || stopped) return
      requested = false
      clearTimeout(startup)
      let sample = null
      if (line.length < 96 * 1024) {
        try { sample = JSON.parse(line) } catch {}
      }
      onLayout(sample)
      if (child === worker && !stopped) later(poll, 220)
    })
    poll(true)
  }
  launch()
  return () => {
    stopped = true
    clearTimeout(timer)
    clearTimeout(startup)
    child?.stdin.end()
    child?.kill()
  }
}

module.exports = { SIZE, taskbarLayout, taskbarPlacement, canRemainDocked, nearTaskbar, dockTarget, floatBounds, watchTaskbar, positionValid }
