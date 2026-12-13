'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { createTransport } = require('./transport.cjs')
const { verifyRelease, createUpdater } = require('./update.cjs')

const json = (data, init) => Response.json(data, init)
const safeStorage = { encryptString: text => Buffer.from(text), decryptString: data => data.toString() }
const destination = '/download/windows/overtone-setup.exe'
const localCookie = 'mymusic_lan_session=' + 'l'.repeat(36)
const publicCookie = 'mymusic_session=' + 'w'.repeat(36)

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'overtone-host-test-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const urls = [], accounts = []
  let proofHash
  const cookie = lan => (lan ? localCookie : publicCookie) + '; HttpOnly; Max-Age=3600'
  const options = { directory, safeStorage, onAccount: id => { accounts.push(id) },
    request: async (raw, init = {}) => {
      const url = new URL(raw), lan = url.protocol === 'http:'
      if (url.pathname === '/healthz') {
        if (options.down === 'all' || options.down === (lan ? 'lan' : 'wan')) throw Error('offline')
        return json({ service: 'mymusic', lan })
      }
      const headers = new Headers(init.headers)
      urls.push({ url, headers, method: init.method })
      if (url.pathname.endsWith('/auth/login')) {
        if (lan) proofHash = headers.get('x-mymusic-route-key')
        return json({ user: { id: 'listener' } }, { headers: { 'Set-Cookie': cookie(lan) } })
      }
      if (url.pathname.endsWith('/auth/wan-session')) {
        const { key } = JSON.parse(init.body)
        assert.equal(lan, false)
        assert.equal(crypto.hash('sha256', key), proofHash)
        assert.equal(headers.has('Cookie'), false)
        return json({}, { headers: { 'Set-Cookie': cookie(false) } })
      }
      if (url.pathname.endsWith('/auth/lan-session')) {
        assert.equal(lan, false)
        assert.equal(headers.get('Cookie'), publicCookie)
        return json({}, { headers: { 'Set-Cookie': cookie(true) } })
      }
      return options.reply ? options.reply(url) : new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 1-3/5' } })
    } }
  return { directory, options, urls, accounts }
}

test('LAN-only login can later switch to WAN and return to LAN without changing the account', async t => {
  const { options, urls, accounts } = await fixture(t)
  options.down = 'wan'
  const transport = createTransport(options)
  await transport.open()
  await transport.fetchPath('/api/v1/auth/login', { method: 'POST', body: '{}' })
  assert.equal(transport.state().active, 'lan')
  assert.equal(transport.session().userId, 'listener')
  assert.match(urls.at(-1).headers.get('x-mymusic-route-key'), /^[0-9a-f]{64}$/)
  const media = await transport.fetchPath('/api/v1/tracks/x/audio', { headers: { range: 'bytes=1-3', cookie: 'untrusted' } })
  assert.equal(media.status, 206)
  assert.equal(media.headers.get('Content-Range'), 'bytes 1-3/5')
  assert.equal(urls.at(-1).headers.get('Cookie'), localCookie)
  assert.equal(urls.at(-1).headers.get('Range'), 'bytes=1-3')
  options.down = 'lan'
  assert.equal((await transport.refresh()).status, 'wan')
  await transport.fetchPath('/api/v1/auth/session')
  assert.equal(urls.at(-1).headers.get('Cookie'), publicCookie)
  assert.equal(transport.session().userId, 'listener')
  options.down = undefined
  const both = await transport.refresh()
  assert.equal(both.status, 'lan')
  assert.equal(both.routes.wan.status, 'reachable')
  await transport.fetchPath('/api/v1/auth/session')
  assert.equal(urls.at(-1).headers.get('Cookie'), localCookie)
  assert.deepEqual(accounts, [null, 'listener'])

  options.down = 'all'
  const cold = createTransport(options)
  await cold.open()
  assert.equal(cold.session().userId, 'listener')
  assert.equal(cold.state().status, 'unavailable')
  assert.equal((await cold.fetchPath('/api/v1/auth/session')).status, 503)
  await cold.signOut()
  assert.equal(cold.session().hasSession, false)
  await assert.rejects(cold.fetchPath('//other.example/api/v1/auth/session'), /无效/)
})

test('WAN login provisions LAN when it returns and a failed read retries on WAN', async t => {
  const { options, urls, accounts } = await fixture(t)
  options.down = 'lan'
  const transport = createTransport(options)
  await transport.open()
  await transport.fetchPath('/api/v1/auth/login', { method: 'POST', body: '{}' })
  assert.equal(transport.state().active, 'wan')
  options.down = undefined
  assert.equal((await transport.refresh()).status, 'lan')
  options.reply = url => {
    if (url.protocol === 'http:') throw Error('network changed')
    return json({ ok: true })
  }
  assert.equal((await transport.fetchPath('/api/v1/test')).status, 200)
  assert.equal(urls.at(-1).headers.get('Cookie'), publicCookie)
  assert.deepEqual(accounts, [null, 'listener'])
})

test('a request queued during a probe cannot use a replacement account', async t => {
  const { options, urls } = await fixture(t)
  const transport = createTransport(options)
  await transport.open()
  await transport.fetchPath('/api/v1/auth/login', { method: 'POST', body: '{}' })
  const original = options.request
  let endProbe
  const blocked = new Promise(resolve => { endProbe = resolve })
  const gated = createTransport({ ...options, request: async (url, init) => {
    if (new URL(url).pathname === '/healthz') await blocked
    return original(url, init)
  } })
  const opened = gated.open()
  await gated.readyAccount()
  const read = gated.fetchPath('/api/v1/test')
  await gated.signOut()
  endProbe()
  await opened
  assert.equal((await read).status, 409)
  assert.equal(urls.some(entry => entry.url.pathname === '/api/v1/test'), false)
})

test('an unpaired legacy LAN session stays offline instead of logging out or changing account', async t => {
  const { options, directory, urls } = await fixture(t)
  await fs.writeFile(path.join(directory, 'desktop-session.bin'), JSON.stringify({
    active: 'lan', sessions: {
      lan: { userId: 'original', token: 'l'.repeat(36), expires: Date.now() + 60000 },
      wan: { userId: 'other', token: 'w'.repeat(36), expires: Date.now() + 60000 },
    },
  }))
  options.down = 'lan'
  const transport = createTransport(options)
  await transport.open()
  assert.equal(transport.session().userId, 'original')
  assert.equal((await transport.fetchPath('/api/v1/auth/session')).status, 503)
  assert.equal(urls.length, 0)
})

test('network status revision changes without invalidating an active request', async t => {
  const { options } = await fixture(t)
  const transport = createTransport(options)
  await transport.open()
  const previous = transport.state().revision
  let complete
  options.reply = () => new Promise(resolve => { complete = resolve })
  const inFlight = transport.fetchPath('/api/v1/test')
  options.down = 'lan'
  await transport.refresh()
  assert.ok(transport.state().revision > previous)
  complete(json({ ok: true }))
  assert.equal((await inFlight).status, 200)
})

test('a revoked cache request resolves before account cleanup waits for that worker', async t => {
  const { options } = await fixture(t)
  let finishWorker
  const draining = new Promise(resolve => { finishWorker = resolve })
  const transport = createTransport({ ...options, onAccount: id => options.revoked && id === null ? draining : undefined })
  await transport.open()
  options.down = 'wan'
  await transport.fetchPath('/api/v1/auth/login', { method: 'POST', body: '{}' })
  options.revoked = true
  options.reply = () => json({}, { status: 401 })
  const expired = await transport.fetchPath('/api/v1/tracks/x/audio')
  assert.equal(expired.status, 401)
  assert.equal(transport.session().hasSession, false)
  finishWorker()
  await transport.readyAccount()
})

function signed(bytes) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  const data = { versionCode: 2, versionName: '1.8.1', size: bytes.length,
    sha256: crypto.hash('sha256', bytes), downloadPath: destination, publishedAt: '2026-12-10T12:00:00+00:00', notes: '更新说明\n第二行' }
  const message = ['Overtone Windows x64', data.versionCode, data.versionName, data.size, data.sha256,
    data.downloadPath, data.publishedAt, crypto.hash('sha256', data.notes), ''].join('\n')
  data.signature = crypto.sign(null, Buffer.from(message), privateKey).toString('base64')
  return { data, publicKey }
}

test('signed desktop manifest binds the installer, build, publication time and notes', () => {
  const { data, publicKey } = signed(Buffer.from('test'))
  assert.equal(verifyRelease(data, publicKey).versionCode, 2)
  for (const [field, value] of Object.entries({ versionCode: 5, versionName: '1.9.0', size: 60,
    publishedAt: '2026-12-11T12:00:00Z', notes: '更改', sha256: '0'.repeat(64), downloadPath: '/another.exe' })) {
    assert.throws(() => verifyRelease({ ...data, [field]: value }, publicKey))
  }
})

test('incomplete, modified, or stale downloaded update is never launched', async t => {
  const { directory } = await fixture(t)
  const { data, publicKey } = signed(Buffer.from('test'))
  let body = 'help'
  const updater = createUpdater({ fetchPath: async url => url === destination ? new Response(body) : json(data),
    publicKey, versionCode: 1, temporary: directory, quit: () => assert.fail('launched'), assertAccount: () => 'owner' })
  assert.equal((await updater.check()).versionCode, 2)
  await assert.rejects(updater.install(3), /版本已变化/)
  await assert.rejects(updater.install(2), /完整性/)
  body = 'te'
  await assert.rejects(updater.install(2), /完整性/)
  assert.deepEqual(await fs.readdir(directory), [])
})
