'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createHash } = require('node:crypto')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { setTimeout: sleep } = require('node:timers/promises')
const { createOffline } = require('../desktop/offline.cjs')

const title = (id, mediaRevision, bytes) => ({ id, title: id, mediaRevision, size: Buffer.byteLength(bytes), format: 'mp3' })
const ids = state => state.tracks.map(track => track.id).sort()
const json = value => Response.json(value)
const missing = () => new Response(null, { status: 404 })
const media = (track, options) => new Request('https://library.test/api/v1/tracks/' + track.id + '/audio?revision=' + track.mediaRevision, options)

async function until(read, predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = read()
    if (predicate(value)) return value
    await sleep(10)
  }
  assert.fail('Timed out waiting for cache: ' + JSON.stringify(read()))
}

async function setup(t, intercept) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'overtone-offline-'))
  const tracks = new Map(), lists = new Map(), calls = []
  const fetchTrack = async (route, options) => {
    const url = new URL(route, 'https://library.test')
    const [, , , kind, id, action] = url.pathname.split('/')
    calls.push({ route, range: options.headers?.Range, action })
    const result = await intercept?.({ route, id, kind, action, options, calls })
    if (result) return result
    if (kind === 'playlists') {
      const members = lists.get(id)
      return members ? json({ name: id, trackIds: members, tracks: members.map(key => tracks.get(key).track) }) : missing()
    }
    const entry = tracks.get(id)
    if (!entry) return missing()
    if (!action) return json(entry.track)
    if (url.searchParams.get('revision') !== entry.track.mediaRevision) return missing()
    const offset = Number((options.headers.Range || '').match(/^bytes=(\d+)-$/)?.[1] || 0)
    return new Response(entry.bytes.subarray(offset), offset ? {
      status: 206, headers: { 'content-range': 'bytes ' + offset + '-' + (entry.bytes.length - 1) + '/' + entry.bytes.length },
    } : {})
  }
  const create = () => createOffline({ root, fetchTrack, onChange() {} })
  let cache = create()
  t.after(async () => {
    await cache.setAccount(null)
    fs.rmSync(root, { recursive: true, force: true })
  })
  await cache.setAccount('alice')
  return {
    get cache() { return cache }, root, lists, calls,
    async restart() { await cache.setAccount(null); cache = create(); await cache.setAccount('alice') },
    add(id, revision = 'v1', bytes = '0123456789') {
      const track = title(id, revision, bytes)
      tracks.set(id, { track, bytes: Buffer.from(bytes) })
      return track
    },
  }
}

test('playlist subscriptions follow membership changes and preserve independent pins and shared tracks', async t => {
  const h = await setup(t)
  for (const id of ['one', 'two', 'three', 'four']) h.add(id)
  h.lists.set('listA', ['one', 'two', 'three'])
  h.lists.set('listB', ['two'])
  await h.cache.saveTrack('one')
  await h.cache.savePlaylist('listA')
  await h.cache.savePlaylist('listB')
  await until(h.cache.snapshot, s => ids(s).length === 3)
  h.lists.set('listA', ['four'])
  await h.cache.syncPlaylists()
  await until(h.cache.snapshot, s => ids(s).includes('four'))
  assert.deepEqual(ids(h.cache.snapshot()), ['four', 'one', 'two'])
  h.lists.delete('listB')
  await h.cache.syncPlaylists()
  h.cache.removePlaylist('listA')
  assert.deepEqual(ids(h.cache.snapshot()), ['one'])
  assert.deepEqual(h.cache.snapshot().pinnedIds, ['one'])
  await h.restart()
  assert.deepEqual(ids(h.cache.snapshot()), ['one'])
})

test('interrupted audio persists across restarts and resumes with an exact byte range', async t => {
  let first = true
  const h = await setup(t, ({ action }) => {
    if (action === 'audio' && first) { first = false; return new Response('0123') }
  })
  const track = h.add('one')
  await h.cache.saveTrack('one')
  const partial = await until(h.cache.snapshot, s => s.pending.some(entry => entry.error))
  assert.equal(partial.pending[0].received, 4)
  assert.equal(h.cache.respond(media(track)), null)
  await h.restart()
  assert.equal(h.cache.snapshot().pending[0].received, 4)
  await h.cache.syncPlaylists()
  await until(h.cache.snapshot, s => ids(s).includes('one'))
  assert.equal(h.calls.filter(call => call.action === 'audio').at(-1).range, 'bytes=4-')
  assert.equal(await h.cache.respond(media(track)).text(), '0123456789')
})

test('an invalid resume range is rejected and an upstream full response safely replaces the partial copy', async t => {
  let attempt = 0
  const h = await setup(t, ({ action }) => {
    if (action !== 'audio') return
    attempt++
    if (attempt === 1) return new Response('0123')
    if (attempt === 2) return new Response('456789', { status: 206, headers: { 'content-range': 'bytes 3-8/10' } })
    return new Response('0123456789')
  })
  const track = h.add('one')
  await h.cache.saveTrack('one')
  await until(h.cache.snapshot, s => s.pending[0]?.error)
  await h.cache.syncPlaylists()
  const failed = await until(h.cache.snapshot, s => s.pending[0]?.error)
  assert.equal(failed.pending[0].received, 4)
  assert.equal(h.cache.respond(media(track)), null)
  await h.cache.syncPlaylists()
  await until(h.cache.snapshot, s => s.tracks.length === 1)
  assert.equal(await h.cache.respond(media(track)).text(), '0123456789')
})

test('a cached track handles GET, HEAD, suffix, bounded, open-ended, and unsatisfiable ranges', async t => {
  const h = await setup(t)
  const track = h.add('one')
  await h.cache.saveTrack(track.id)
  await until(h.cache.snapshot, s => s.tracks.length === 1)
  const head = h.cache.respond(media(track, { method: 'HEAD' }))
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-length'), '10')
  assert.equal(head.headers.get('content-type'), 'audio/mpeg')
  assert.equal(await head.text(), '')
  for (const [range, expected, contentRange] of [
    ['bytes=2-5', '2345', 'bytes 2-5/10'], ['bytes=8-', '89', 'bytes 8-9/10'],
    ['bytes=-4', '6789', 'bytes 6-9/10'], ['bytes=8-20', '89', 'bytes 8-9/10'],
  ]) {
    const response = h.cache.respond(media(track, { headers: { range } }))
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), contentRange)
    assert.equal(response.headers.get('content-length'), String(expected.length))
    assert.equal(await response.text(), expected)
  }
  for (const range of ['bytes=10-', 'bytes=8-2', 'bytes=-0', 'bytes=-']) {
    const response = h.cache.respond(media(track, { headers: { range } }))
    assert.equal(response.status, 416)
    assert.equal(response.headers.get('content-range'), 'bytes */10')
  }
})

test('the reported cache directory contains the active account’s audio and remains available offline', async t => {
  let offline = false
  const h = await setup(t, () => { if (offline) throw Error('Offline') })
  const aliceDirectory = h.cache.snapshot().storagePath
  assert.equal(path.dirname(aliceDirectory), h.root)
  assert.ok(fs.statSync(aliceDirectory).isDirectory())

  const track = h.add('one')
  await h.cache.saveTrack(track.id)
  await until(h.cache.snapshot, s => s.tracks.length === 1)
  const names = fs.readdirSync(aliceDirectory).filter(name => name.endsWith('.mp3'))
  assert.equal(names.length, 1)
  assert.match(names[0], /^one /)
  assert.equal(fs.readFileSync(path.join(aliceDirectory, names[0]), 'utf8'), '0123456789')

  offline = true
  await h.restart()
  assert.equal(h.cache.snapshot().storagePath, aliceDirectory)
  assert.deepEqual(ids(h.cache.snapshot()), ['one'])
  await h.cache.setAccount('bob')
  const empty = h.cache.snapshot()
  assert.deepEqual(empty.tracks, [])
  assert.notEqual(empty.storagePath, aliceDirectory)
  assert.ok(fs.statSync(empty.storagePath).isDirectory())
})

test('1.8.2 account migration retains audio, manual pins, playlists and partial downloads without duplicating media', async t => {
  const h = await setup(t)
  const finished = h.add('complete'), pending = h.add('pending')
  Object.assign(finished, { title: '月光', artist: '小陈', format: 'FLAC' })
  Object.assign(pending, { title: '下一首', artist: '小李' })
  const dir = h.cache.snapshot().storagePath
  const key = track => createHash('sha256').update(track.id + '\n' + track.mediaRevision).digest('hex')
  await h.cache.setAccount(null)
  const entries = {}
  for (const track of [finished, pending]) {
    entries[track.id] = { track, manual: true, complete: track === finished, received: track === finished ? 10 : 4, touched: 10 }
  }
  const playlists = { saved: { id: 'saved', name: '旧歌单', trackIds: [finished.id] } }
  h.lists.set('saved', [finished.id])
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({ entries, playlists, limitGb: 5 }))
  fs.writeFileSync(path.join(dir, key(finished)), '0123456789')
  fs.writeFileSync(path.join(dir, key(pending) + '.part'), '0123')
  fs.writeFileSync(path.join(dir, '自己放的歌.mp3'), 'keep')

  await h.cache.setAccount('alice')
  const state = h.cache.snapshot()
  assert.equal(state.storagePath, dir)
  assert.deepEqual(ids(state), [finished.id])
  assert.deepEqual(state.pinnedIds.sort(), [finished.id, pending.id])
  assert.deepEqual(state.playlists, [playlists.saved])
  assert.equal(state.pending[0].received, 4)
  assert.equal(state.limitGb, 5)
  assert.equal(h.calls.length, 0)
  const file = fs.readdirSync(dir).find(name => name.startsWith('月光 - 小陈 ') && name.endsWith('.flac'))
  assert.equal(fs.readFileSync(path.join(dir, file), 'utf8'), '0123456789')
  assert.equal(fs.existsSync(path.join(dir, key(finished))), false)
  assert.equal(await h.cache.respond(media(finished)).text(), '0123456789')

  await h.restart()
  assert.equal(h.calls.length, 0)
  await h.cache.syncPlaylists()
  await until(h.cache.snapshot, s => s.tracks.length === 2)
  assert.deepEqual(h.calls.filter(call => call.action === 'audio').map(call => call.range), ['bytes=4-'])
  assert.ok(fs.readdirSync(dir).some(name => name.startsWith('下一首 - 小李 ') && name.endsWith('.mp3')))
  await h.cache.clear()
  assert.deepEqual(fs.readdirSync(dir).sort(), ['index.json', '自己放的歌.mp3'])
})

test('a legacy file in use stays playable and gains the inferred WAV extension once unlocked', async t => {
  const h = await setup(t)
  // A valid mono PCM wave with one silent 16-bit sample at 8000 Hz.
  const wave = Buffer.from('524946462600000057415645666d74201000000001000100401f0000803e00000200100064617461020000000000', 'hex')
  const track = h.add('legacy-wave', 'v1', wave)
  delete track.format
  track.title = '乐音'
  const dir = h.cache.snapshot().storagePath
  await h.cache.setAccount(null)
  const old = path.join(dir, createHash('sha256').update(track.id + '\n' + track.mediaRevision).digest('hex'))
  fs.writeFileSync(old, wave)
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    entries: { [track.id]: { track, complete: true, manual: false, received: wave.length, touched: 1 } },
    playlists: {}, limitGb: 2,
  }))
  const rename = fs.renameSync
  const lock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === old) throw Object.assign(Error('Sharing violation'), { code: 'EPERM' })
    return rename(from, to)
  })
  await h.cache.setAccount('alice')
  assert.deepEqual(ids(h.cache.snapshot()), [track.id])
  assert.deepEqual(Buffer.from(await h.cache.respond(media(track)).arrayBuffer()), wave)
  lock.mock.restore()
  await h.restart()
  const name = fs.readdirSync(dir).find(file => file.startsWith('乐音 ') && file.endsWith('.wav'))
  assert.deepEqual(fs.readFileSync(path.join(dir, name)), wave)
  assert.ok(!fs.existsSync(old))
  assert.equal(h.cache.respond(media(track, { method: 'HEAD' })).headers.get('content-type'), 'audio/wav')
  assert.equal(h.calls.length, 0)
})

test('readable Windows file names preserve formats and distinct tracks, sanitize metadata, and follow a metadata edit', async t => {
  const h = await setup(t)
  const dir = h.cache.snapshot().storagePath
  const formats = ['mp3','flac','m4a','mp4','aac','ogg','oga','opus','wav','aif','aiff','ape']
  const tracks = [...formats, 'mp3'].map((format, index) => {
    const track = h.add('song' + index, 'v1', 'media' + index)
    return Object.assign(track, { title: 'CON.歌/名<>:' + '🌙'.repeat(100), artist: '艺人\\乐队?', format: format.toUpperCase() })
  })
  for (const track of tracks) await h.cache.saveTrack(track.id)
  await until(h.cache.snapshot, s => s.tracks.length === tracks.length)
  const names = fs.readdirSync(dir).filter(name => name !== 'index.json')
  assert.deepEqual(names.map(name => path.extname(name).slice(1)).sort(), [...formats, 'mp3'].sort())
  for (const name of names) {
    assert.match(name, /^_CON\.歌 名/u)
    assert.match(name, /艺人 乐队/)
    assert.doesNotMatch(name, /[<>:"/\\|?*\x00-\x1f]/u)
    assert.ok(Buffer.byteLength(name) <= 255)
  }
  const bytes = names.map(name => fs.readFileSync(path.join(dir, name), 'utf8'))
  assert.deepEqual(bytes.sort(), tracks.map((_, i) => 'media' + i).sort())

  const first = tracks[0]
  first.title = '新曲名'
  await h.cache.syncPlaylists()
  const renamed = fs.readdirSync(dir).find(name => name.startsWith('新曲名 - 艺人 ') && name.endsWith('.mp3'))
  assert.equal(fs.readFileSync(path.join(dir, renamed), 'utf8'), 'media0')
  assert.equal(h.calls.filter(call => call.route.startsWith('/api/v1/tracks/' + first.id + '/audio?')).length, 1)
  await h.restart()
  assert.equal(await h.cache.respond(media(first)).text(), 'media0')
  fs.unlinkSync(path.join(dir, renamed))
  assert.ok(!ids(h.cache.snapshot()).includes(first.id))
  assert.equal(h.cache.respond(media(first)), null)
  await h.restart()
  assert.ok(!ids(h.cache.snapshot()).includes(first.id))
  await h.cache.syncPlaylists()
  await until(h.cache.snapshot, s => s.tracks.length === tracks.length)
  assert.equal(await h.cache.respond(media(first)).text(), 'media0')
})

test('account changes isolate files, pending metadata, and subscription state', async t => {
  let resume, start
  const started = new Promise(resolve => { start = resolve })
  const waiting = new Promise(resolve => { resume = resolve })
  const h = await setup(t, async ({ id, action }) => {
    if (id === 'late' && !action) { start(); await waiting }
  })
  const track = h.add('one')
  h.add('late')
  h.lists.set('listA', ['one'])
  await h.cache.savePlaylist('listA')
  await until(h.cache.snapshot, s => s.tracks.length === 1)
  const pin = h.cache.saveTrack('late')
  const rejected = assert.rejects(pin)
  await started
  await h.cache.setAccount('bob')
  resume()
  await rejected
  assert.deepEqual(ids(h.cache.snapshot()), [])
  assert.deepEqual(h.cache.snapshot().playlists, [])
  assert.equal(h.cache.respond(media(track)), null)
  await h.cache.setAccount('alice')
  assert.deepEqual(ids(h.cache.snapshot()), ['one'])
  assert.equal(await h.cache.respond(media(track)).text(), '0123456789')
})

test('synchronization refreshes solo and subscribed revisions and never serves an obsolete version', async t => {
  const h = await setup(t)
  const oldTrack = h.add('solo')
  const subscribed = h.add('member')
  h.lists.set('listA', ['member'])
  await h.cache.saveTrack('solo')
  await h.cache.savePlaylist('listA')
  await until(h.cache.snapshot, s => s.tracks.length === 2)
  const updated = h.add('solo', 'v2', 'new version')
  const updatedMember = h.add('member', 'v3', 'fresh')
  await h.cache.syncPlaylists()
  await until(h.cache.snapshot, s => s.tracks.length === 2 && !s.pending.length)
  assert.equal(h.cache.respond(media(oldTrack)), null)
  assert.equal(h.cache.respond(media(subscribed)), null)
  assert.equal(await h.cache.respond(media(updated)).text(), 'new version')
  assert.equal(await h.cache.respond(media(updatedMember)).text(), 'fresh')
})

test('an older metadata reply arriving after clear cannot repopulate the cache', async t => {
  let unblock, entered
  const waiting = new Promise(done => { unblock = done })
  const started = new Promise(done => { entered = done })
  const h = await setup(t, async ({ action }) => { if (!action) { entered(); await waiting } })
  h.add('one')
  const attempt = h.cache.saveTrack('one')
  const rejected = assert.rejects(attempt)
  await started
  await h.cache.clear()
  unblock()
  await rejected
  assert.deepEqual(h.cache.snapshot().pinnedIds, [])
  assert.deepEqual(h.cache.snapshot().pending, [])
})


test('quota eviction keeps manual pins and current playback while removing unpinned content', async t => {
  const h = await setup(t)
  const manual = h.add('pinned'), old = h.add('recently-played'), active = h.add('playing')
  h.cache.setLimit(5)
  await h.cache.saveTrack(manual.id)
  h.cache.trackFinished(old)
  h.cache.trackFinished(active)
  await until(h.cache.snapshot, s => s.tracks.length === 3)
  await h.cache.setAccount(null)

  // Sparse files exercise the actual GiB cap without allocating the fixture's logical size.
  const hash = value => createHash('sha256').update(value).digest('hex')
  const dir = path.join(h.root, hash('alice'))
  const index = path.join(dir, 'index.json')
  const data = JSON.parse(fs.readFileSync(index, 'utf8'))
  for (const entry of Object.values(data.entries)) {
    entry.track.size = 800 * 1024 ** 2
    const file = fs.readdirSync(dir).find(name => name.startsWith(entry.track.title + ' ') && name.endsWith('.mp3'))
    fs.truncateSync(path.join(dir, file), entry.track.size)
  }
  fs.writeFileSync(index, JSON.stringify(data))
  await h.cache.setAccount('alice')
  h.cache.protect(active)
  h.cache.setLimit(2)
  assert.deepEqual(ids(h.cache.snapshot()), [manual.id, active.id].sort())
  assert.deepEqual(h.cache.snapshot().pinnedIds, [manual.id])
  assert.ok(h.cache.snapshot().usedBytes <= h.cache.snapshot().limitBytes)
  assert.equal(h.cache.respond(media(old)), null)
})

test('lowering a limit reserves the full length of unfinished pinned downloads', async t => {
  const large = { ...title('large', 'v1', 'a'), size: 3 * 1024 ** 3 }
  const h = await setup(t, ({ action }) => action ? new Response('short') : json(large))
  h.cache.setLimit(5)
  await h.cache.saveTrack(large.id)
  await until(h.cache.snapshot, s => s.pending.some(entry => entry.error))
  assert.throws(() => h.cache.setLimit(2), /上限/)
  assert.equal(h.cache.snapshot().limitGb, 5)
  h.cache.removeTrack(large.id)
  h.cache.setLimit(2)
  assert.equal(h.cache.snapshot().limitGb, 2)
})


test('natural completion of a lightweight local track resolves metadata, excluding online and offline playback', async t => {
  const h = await setup(t)
  const track = h.add('local')
  await h.cache.trackFinished({ id: 'preview', source: 'fixture', title: 'preview' })
  await h.cache.trackFinished({ ...track, offline: true })
  assert.equal(h.calls.length, 0)
  await h.cache.trackFinished({ id: track.id, title: track.title })
  await until(h.cache.snapshot, s => s.tracks.length === 1)
  assert.deepEqual(h.cache.snapshot().pinnedIds, [])
  assert.equal(h.cache.snapshot().tracks[0].mediaRevision, 'v1')
  assert.equal(await h.cache.respond(media(track)).text(), '0123456789')
})
