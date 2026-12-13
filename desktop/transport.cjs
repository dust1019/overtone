'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash, randomBytes } = require('node:crypto')

const routes = {
  lan: { origin: 'http://192.168.50.20:38222', cookie: 'mymusic_lan_session' },
  wan: { origin: 'https://music.example.com:8443', cookie: 'mymusic_session' },
}
const goodToken = /^[A-Za-z0-9_-]{20,200}$/
const goodKey = /^[0-9a-f]{64}$/
const probeInterval = 15_000
const unavailable = () => Response.json({}, { status: 503 })

function createTransport({ directory, safeStorage, onAccount, request = fetch }) {
  const savePath = path.join(directory, 'desktop-session.bin')
  let active = 'wan'
  let sessions = {}
  let userId
  let connected = false
  let generation = 0
  let revision = 0
  let changes = Promise.resolve()
  let status = { lan: { status: 'unknown' }, wan: { status: 'unknown' } }
  let probe
  let nextProbe = 0
  const failedUntil = { lan: 0, wan: 0 }

  function stored(route) {
    const entry = sessions[route]
    return entry && entry.userId === userId && entry.expires > Date.now() ? entry : null
  }
  const hasSession = () => !!(stored('lan') || stored('wan'))
  function save() {
    const data = safeStorage.encryptString(JSON.stringify({ active, sessions, userId }))
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(savePath + '.tmp', data, { mode: 0o600 })
    fs.renameSync(savePath + '.tmp', savePath)
  }
  function notifyAccount() {
    const id = hasSession() ? userId : null
    changes = changes.catch(() => {}).then(() => onAccount(id))
    return changes
  }
  async function open() {
    try {
      const data = JSON.parse(safeStorage.decryptString(fs.readFileSync(savePath)))
      if (Object.hasOwn(routes, data.active)) active = data.active
      userId = data.userId ?? data.sessions?.[active]?.userId
      for (const route of Object.keys(routes)) {
        const entry = data.sessions?.[route]
        if (typeof userId === 'string' && entry?.userId === userId && goodToken.test(entry.token)
            && Number.isFinite(entry.expires) && entry.expires > Date.now()) sessions[route] = entry
      }
    } catch { /* First use has no saved session. */ }
    await notifyAccount()
    await refresh()
  }
  function state() {
    return {
      revision, active, status: connected ? active : 'unavailable',
      routes: Object.fromEntries(Object.keys(routes).map(key => [key, { url: routes[key].origin, ...status[key] }])),
    }
  }
  function cookieSession(response, route, id) {
    const name = routes[route].cookie + '='
    const cookie = response.headers.getSetCookie().find(value => value.startsWith(name))
    const token = cookie?.slice(name.length).split(';')[0]
    const age = Number(/(?:^|;)\s*max-age=(\d+)/i.exec(cookie || '')?.[1])
    if (!goodToken.test(token || '') || !(age > 0)) return null
    return { userId: id, token, expires: Date.now() + age * 1000 }
  }
  async function provision(route) {
    const epoch = generation
    const source = stored(route === 'lan' ? 'wan' : 'lan')
    if (!source || (route === 'wan' && !goodKey.test(source.key || ''))) return
    const headers = { Origin: routes.wan.origin, 'X-MyMusic-Client': 'desktop', 'Content-Type': 'application/json' }
    if (route === 'lan') {
      headers.Cookie = routes.wan.cookie + '=' + source.token
      headers['X-MyMusic-User'] = source.userId
    }
    try {
      const response = await request(routes.wan.origin + '/api/v1/auth/' + route + '-session', {
        method: 'POST', headers, redirect: 'error', signal: AbortSignal.timeout(2800),
        body: JSON.stringify(route === 'wan' ? { key: source.key } : {}),
      })
      const entry = response.ok && cookieSession(response, route, source.userId)
      await response.body?.cancel().catch(() => {})
      if (entry && epoch === generation && !stored(route)) {
        sessions[route] = entry
        save()
      }
    } catch { /* Keep the existing session even if the other entry is unavailable. */ }
  }
  async function probeRoute(key) {
    if (Date.now() < failedUntil[key]) return { status: 'unavailable' }
    const started = Date.now()
    try {
      const response = await request(routes[key].origin + '/healthz', { redirect: 'error', signal: AbortSignal.timeout(2800) })
      const data = await response.json()
      if (!response.ok || data.service !== 'mymusic' || (key === 'lan' && data.lan !== true)) throw Error()
      return { status: 'reachable', latencyMs: Date.now() - started }
    } catch { return { status: 'unavailable' } }
  }
  async function refresh(force = true) {
    if (probe) return probe
    if (!force && Date.now() < nextProbe) return state()
    probe = (async () => {
      const [lan, wan] = await Promise.all([probeRoute('lan'), probeRoute('wan')])
      status = { lan, wan }
      if (hasSession() && wan.status === 'reachable') {
        if (!stored('lan') && lan.status === 'reachable') await provision('lan')
        else if (!stored('wan')) await provision('wan')
      }
      const route = ['lan', 'wan'].find(key => status[key].status === 'reachable' && (!hasSession() || stored(key)))
      if (route) active = route
      connected = !!route
      revision++
      const now = Date.now()
      nextProbe = Math.min(now + probeInterval, ...Object.values(failedUntil).filter(until => until > now))
      return state()
    })().finally(() => { probe = null })
    return probe
  }
  async function signOut() {
    sessions = {}
    userId = undefined
    generation++
    nextProbe = 0
    save()
    await notifyAccount()
  }
  async function fetchPath(relative, init = {}, retry = true, epoch = generation) {
    const canonical = new URL(relative, routes.wan.origin)
    if (!relative.startsWith('/') || canonical.origin !== routes.wan.origin ||
      !(/^\/api\/v1\//.test(canonical.pathname) || /^\/download\//.test(canonical.pathname) || canonical.pathname === '/healthz') ||
      ['/api/v1/auth/lan-session', '/api/v1/auth/wan-session'].includes(canonical.pathname)) {
      throw Error('无效的应用请求')
    }
    await refresh(false)
    if (epoch !== generation) return new Response(null, { status: 409 })
    if (!connected) return unavailable()
    const route = active
    const config = routes[route]
    const url = new URL(canonical.pathname + canonical.search, config.origin)
    const method = (init.method || 'GET').toUpperCase()
    const incoming = new Headers(init.headers)
    const headers = new Headers({ 'Accept-Encoding': 'identity' })
    for (const key of ['accept', 'content-type', 'range', 'if-range', 'if-none-match', 'x-mymusic-user']) {
      if (incoming.has(key)) headers.set(key, incoming.get(key))
    }
    const login = url.pathname === '/api/v1/auth/login' && method === 'POST'
    const current = stored(route)
    let key
    if (login) headers.set('X-MyMusic-Client', 'desktop')
    if (login && route === 'lan') {
      key = randomBytes(32).toString('hex')
      headers.set('X-MyMusic-Route-Key', createHash('sha256').update(key).digest('hex'))
    }
    if (current && !login) {
      headers.set('Cookie', config.cookie + '=' + current.token)
      if (!headers.has('x-mymusic-user')) headers.set('x-mymusic-user', current.userId)
    }
    if (!['GET', 'HEAD'].includes(method)) headers.set('Origin', config.origin)
    const deadline = AbortSignal.timeout(url.pathname.startsWith('/api/v1/auth/') ? 5000
      : (url.pathname.includes('/audio') || url.pathname.includes('/stream') || url.pathname.startsWith('/download/')) ? 3600000 : 30000)
    const signal = init.signal ? AbortSignal.any([deadline, init.signal]) : deadline
    let response
    try {
      response = await request(url, { method, headers, redirect: 'error',
        ...(init.body ? { body: init.body, duplex: 'half' } : {}), signal })
    } catch (error) {
      if (init.signal?.aborted) throw error
      failedUntil[route] = Date.now() + 5000
      nextProbe = 0
      if (retry && ['GET', 'HEAD'].includes(method) && epoch === generation) {
        await refresh(false)
        if (connected && active !== route) return fetchPath(relative, init, false, epoch)
      }
      return unavailable()
    }
    if (epoch !== generation) {
      await response.body?.cancel().catch(() => {})
      return new Response(null, { status: 409 })
    }
    if (login && response.ok) {
      const data = await response.clone().json()
      const id = data.user?.id
      const entry = id && cookieSession(response, route, id)
      if (!entry) throw Error('登录凭据无效')
      if (epoch !== generation) return new Response(null, { status: 409 })
      generation++
      sessions = {}
      userId = id
      sessions[route] = { ...entry, ...(key ? { key } : {}) }
      save()
      nextProbe = 0
      await notifyAccount()
      await refresh(false)
    } else if (url.pathname === '/api/v1/auth/logout' && response.ok) {
      await signOut()
    } else if (response.status === 401 && current && sessions[route] === current) {
      delete sessions[route]
      save()
      nextProbe = 0
      if (hasSession()) {
        await response.body?.cancel().catch(() => {})
        if (retry && ['GET', 'HEAD'].includes(method)) {
          await refresh(false)
          if (connected) return fetchPath(relative, init, false, epoch)
        }
        return unavailable()
      }
      generation++
      // A cache worker may own this request. Let it consume the 401 before draining it.
      void notifyAccount().catch(() => {})
    }
    const exposed = new Headers()
    for (const key of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified', 'content-disposition']) {
      if (response.headers.has(key)) exposed.set(key, response.headers.get(key))
    }
    exposed.set('Cache-Control', 'no-store')
    return new Response(response.body, { status: response.status, headers: exposed })
  }
  return { open, refresh, state, signOut, fetchPath, readyAccount: () => changes,
    session: () => ({ hasSession: hasSession(), userId: hasSession() ? userId : undefined }) }
}

module.exports = { createTransport }
