import { desktop } from './windows'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ChevronDown, Globe, Network, RefreshCw, X } from 'lucide-react'
import { createPortal } from 'react-dom'
import { api } from './api'
import { native, type NativeConnection } from './platform'
import { IconButton } from './ui'
import { surfaceMotion } from './shared-motion'

export interface ConnectionProps {
  connection?: NativeConnection
  onConnection: (connection: NativeConnection) => void
}

const labels = { lan: '内网', wan: '外网', p2p: 'P2P' } as const
const routes = ['lan', 'wan', 'p2p'] as const
type Route = typeof routes[number]
type Result = { status: 'unknown' | 'checking' | 'reachable' | 'unavailable' | 'disabled'; latencyMs?: number }
type Addresses = Partial<Record<Route, string | null>>
const states = { unknown: '待检测', checking: '检测中', reachable: '已连接', unavailable: '不可用', disabled: '未启用' }

function RouteMark({ route }: { route: Route }) {
  if (route === 'p2p') return (
    <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M8 12h8" strokeLinecap="round" />
      <circle cx="5" cy="12" r="3" /><circle cx="19" cy="12" r="3" />
    </svg>
  )
  const Icon = route === 'lan' ? Network : Globe
  return <Icon size={22} aria-hidden="true" />
}

function routeFocusFallback(trigger: HTMLElement) {
  return trigger.closest('.playing-header, .app-header, .entry-actions')?.querySelector<HTMLElement>('.playing-close, .theme-toggle')
}

function RoutePopover({ title, anchor, close, children }: {
  title: string; anchor: RefObject<HTMLButtonElement | null>; close: () => void; children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = useRef(close)
  const [host, setHost] = useState(() => document.fullscreenElement ?? document.body)
  dismiss.current = close
  useEffect(() => {
    const sync = () => setHost(document.fullscreenElement ?? document.body)
    document.addEventListener('fullscreenchange', sync)
    return () => document.removeEventListener('fullscreenchange', sync)
  }, [])
  useLayoutEffect(() => {
    const panel = dialog.current!
    const trigger = anchor.current!
    const fallback = routeFocusFallback(trigger)
    panel.show()
    function position() {
      const badge = trigger.getBoundingClientRect()
      panel.style.setProperty('--trigger-right', badge.right + 'px')
      panel.style.setProperty('--trigger-middle', (badge.left + badge.width / 2) + 'px')
      panel.style.setProperty('--trigger-bottom', badge.bottom + 'px')
    }
    position()
    const leave = surfaceMotion(panel, 'panel')
    panel.focus({ preventScroll: true })
    function outside(event: PointerEvent) {
      const target = event.target
      if (target instanceof Node && !panel.contains(target) && !trigger.contains(target)) dismiss.current()
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && [...document.querySelectorAll('dialog[open]')].at(-1) === panel) {
        event.preventDefault()
        dismiss.current()
      }
    }
    window.addEventListener('pointerdown', outside)
    window.addEventListener('keydown', escape)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      window.removeEventListener('pointerdown', outside)
      window.removeEventListener('keydown', escape)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      leave()
      panel.close()
      queueMicrotask(() => {
        if (dialog.current?.open) return
        const target = trigger.isConnected ? trigger : fallback
        if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true })
      })
    }
  }, [anchor, host])
  return createPortal(<dialog ref={dialog} tabIndex={-1} aria-label={title} className="route-popover"
    onCancel={event => { event.preventDefault(); close() }}>
    <div className="route-popover-scroll">
      {children}
    </div>
  </dialog>, host)
}

interface RouteControlProps {
  active?: Route
  unavailable?: boolean
  results: Partial<Record<Route, Result>>
  addresses: Addresses
  busy: boolean
  check: () => void
  cancel?: () => void
}

function RouteControl({ active, unavailable, results, addresses, busy, check, cancel }: RouteControlProps) {
  const anchor = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const close = () => { cancel?.(); setOpen(false) }
  const label = active ? `${labels[active]} · 已连接` : unavailable ? '连接不可用' : '连接待检测'
  return <>
    <button ref={anchor} type="button" className="connection-badge connection-badge-label" data-state={active ? 'reachable' : unavailable ? 'unavailable' : 'unknown'}
      aria-label={label} aria-haspopup="dialog" aria-expanded={open}
      onClick={() => { if (open) close(); else { setOpen(true); check() } }}>
      <span className="connection-dot" aria-hidden="true" />{active ? `${labels[active]}连接` : label}<ChevronDown size={13} aria-hidden="true" />
    </button>
    {open && <RoutePopover title="连接状态" anchor={anchor} close={close}>
      <ul className="connection-lines" role="list" aria-live="polite">
        {routes.map(route => {
          const result = results[route] ?? { status: route === 'p2p' ? 'disabled' : 'unknown' }
          const address = addresses[route]
          const current = route === active
          return <li key={route} data-route={route} data-state={result.status} aria-current={current ? 'true' : undefined}>
            <span className="connection-mark" role="img" aria-label={`${labels[route]} · ${states[result.status]}`}>
              <RouteMark route={route} />
            </span>
            <span className="connection-address" dir="ltr">{address && (address.endsWith('/') ? address : address + '/')}</span>
            <span className="connection-latency" aria-hidden={result.latencyMs === undefined ? true : undefined}>
              {result.status === 'reachable' && result.latencyMs !== undefined ? `${result.latencyMs} ms` : result.status === 'checking' ? '…' : '—'}
            </span>
          </li>
        })}
      </ul>
      <div className="connection-tools">
        <IconButton label="重新检测" disabled={busy} onClick={check}><RefreshCw size={16} aria-hidden="true" /></IconButton>
        <IconButton label="关闭" onClick={close}><X size={18} aria-hidden="true" /></IconButton>
      </div>
    </RoutePopover>}
  </>
}

export function ConnectionSelector({ connection, onConnection }: ConnectionProps) {
  const [busy, setBusy] = useState(false)
  async function check() {
    if (busy) return
    setBusy(true)
    try {
      onConnection(await (desktop ? desktop.getConnectionState(true) : native.getConnectionState({ refresh: true })))
    } catch { /* A failed refresh leaves the last observed state in place. */ }
    finally { setBusy(false) }
  }
  const active = connection?.status === 'lan' || connection?.status === 'wan' ? connection.status : undefined
  const unavailable = connection?.status === 'unavailable'
  const results: Partial<Record<Route, Result>> = { ...connection?.routes }
  for (const route of ['lan', 'wan'] as const) {
    if (busy && results[route]?.status !== 'reachable') results[route] = { status: 'checking' }
  }
  return <RouteControl active={active} unavailable={unavailable} results={results}
    addresses={{ lan: connection?.routes.lan.url, wan: connection?.routes.wan.url }}
    busy={busy} check={() => void check()} />
}

type WebRoutes = Awaited<ReturnType<typeof api.connection>>
type WebHealth = { status: 'reachable'; latencyMs: number; lan?: boolean } | { status: 'unavailable' }
const unavailableHealth: WebHealth = { status: 'unavailable' }

async function measure(origin: string, signal: AbortSignal, alternateLan = false): Promise<WebHealth> {
  const options: RequestInit & { targetAddressSpace?: 'local' } = {
    cache: 'no-store', credentials: 'omit', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    ...(alternateLan ? { targetAddressSpace: 'local' } : {}),
  }
  const started = performance.now()
  try {
    const response = await fetch(new URL('/healthz', origin), options)
    const result: unknown = await response.json()
    if (response.ok && result && typeof result === 'object' && 'service' in result && result.service === 'mymusic') {
      return { latencyMs: Math.round(performance.now() - started), status: 'reachable',
        lan: 'lan' in result && typeof result.lan === 'boolean' ? result.lan : undefined }
    }
  } catch { /* Browser policy can block a probe to the LAN. */ }
  return unavailableHealth
}

const WebConnection = createContext<{
  configuration?: WebRoutes; health?: WebHealth; refresh: () => Promise<void>
} | null>(null)

export function WebConnectionProvider({ authenticated, children }: { authenticated: boolean; children: ReactNode }) {
  const [configuration, setConfiguration] = useState<WebRoutes>()
  const [health, setHealth] = useState<WebHealth>()
  const misses = useRef(0)
  const retry = useRef<number | undefined>(undefined)
  const request = useRef<{ controller: AbortController; done: Promise<void> } | undefined>(undefined)

  const refresh = useCallback(function refresh(): Promise<void> {
    window.clearTimeout(retry.current)
    if (!window.navigator.onLine) {
      request.current?.controller.abort()
      request.current = undefined
      misses.current = 2
      setHealth(unavailableHealth)
      return Promise.resolve()
    }
    if (request.current) return request.current.done
    const controller = new AbortController()
    const done = measure(location.origin, controller.signal).then(result => {
      if (controller.signal.aborted) return
      if (result.status === 'reachable') {
        misses.current = 0
        setHealth(result)
      } else if (++misses.current >= 2) setHealth(unavailableHealth)
      else if (!document.hidden) retry.current = window.setTimeout(() => void refresh(), 850)
    }).finally(() => {
      if (request.current?.controller === controller) request.current = undefined
    })
    request.current = { controller, done }
    return done
  }, [])

  useEffect(() => {
    function foreground() { if (!document.hidden) void refresh() }
    const networkChange = () => { void refresh() }
    foreground()
    const interval = window.setInterval(foreground, 10_000)
    window.addEventListener('online', networkChange)
    window.addEventListener('offline', networkChange)
    window.addEventListener('focus', foreground)
    document.addEventListener('visibilitychange', foreground)
    return () => {
      window.clearInterval(interval)
      window.clearTimeout(retry.current)
      request.current?.controller.abort()
      request.current = undefined
      window.removeEventListener('online', networkChange)
      window.removeEventListener('offline', networkChange)
      window.removeEventListener('focus', foreground)
      document.removeEventListener('visibilitychange', foreground)
    }
  }, [refresh])

  useEffect(() => {
    if (!authenticated) { setConfiguration(undefined); return }
    let active = true
    void api.connection().then(value => { if (active) setConfiguration(value) }).catch(() => {})
    return () => { active = false }
  }, [authenticated])

  return <WebConnection.Provider value={{ configuration, health, refresh }}>{children}</WebConnection.Provider>
}

export function WebConnectionStatus() {
  const connection = useContext(WebConnection)
  const [results, setResults] = useState<Partial<Record<Route, Result>>>({})
  const [busy, setBusy] = useState(false)
  const probe = useRef<AbortController>(null)
  useEffect(() => () => probe.current?.abort(), [])
  const health = connection?.health
  const unavailable = health?.status === 'unavailable'
  const configuration = connection?.configuration
  const current = routes.find(route => configuration?.origins[route] === location.origin)
    ?? routes.find(route => route === configuration?.active)
    ?? (health?.status === 'reachable' && health.lan !== undefined ? health.lan ? 'lan' : 'wan' : undefined)
  const shown = { ...results }
  if (current && health) shown[current] = health

  async function check() {
    probe.current?.abort()
    const attempt = new AbortController()
    probe.current = attempt
    setBusy(true)
    try {
      await Promise.all([connection?.refresh(), ...(['lan', 'wan'] as const).map(async route => {
        const origin = configuration?.origins[route]
        if (!origin || route === current || origin === location.origin) return
        setResults(previous => ({ ...previous, [route]: previous[route]?.status === 'reachable'
          ? previous[route] : { status: 'checking' } }))
        const health = await measure(origin, attempt.signal, route === 'lan')
        const result = route === 'lan' && health.status === 'reachable' && !health.lan ? unavailableHealth : health
        if (!attempt.signal.aborted) setResults(previous => ({ ...previous, [route]: result }))
      })])
    } finally { if (!attempt.signal.aborted) setBusy(false) }
  }

  function cancel() {
    probe.current?.abort()
    setBusy(false)
    setResults(previous => Object.fromEntries(Object.entries(previous).filter(([, result]) => result.status !== 'checking')))
  }

  return <RouteControl active={health?.status === 'reachable' ? current : undefined} unavailable={unavailable} results={shown}
    addresses={configuration?.origins ?? {}} busy={busy} check={() => void check()} cancel={cancel} />
}
