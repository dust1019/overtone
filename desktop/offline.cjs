'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { Readable } = require('node:stream')

const GB = 1024 ** 3
const limits = [2, 5, 10, 20]
const digest = value => createHash('sha256').update(value).digest('hex')
const byteSize = file => {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false })
  return stat?.isFile() ? stat.size : 0
}
const validId = id => typeof id === 'string' && /^[\w-]{1,150}$/.test(id) && !Object.hasOwn(Object.prototype, id)
const mediaKey = track => digest(track.id + '\n' + track.mediaRevision)
const audioTypes = {
  mp3: 'audio/mpeg', flac: 'audio/flac', m4a: 'audio/mp4', mp4: 'audio/mp4', aac: 'audio/aac',
  ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', ape: 'audio/ape',
}
const knownFormat = track => {
  const format = String(track.format || '').toLowerCase()
  return Object.hasOwn(audioTypes, format) ? format : undefined
}
function nameKey(name) {
  const match = / \[ot-([a-f0-9]{20})\]\.([a-z0-9]+)$/.exec(name)
  return match && (Object.hasOwn(audioTypes, match[2]) || match[2] === 'audio') ? match[1] : undefined
}
const legacyAudio = /^[a-f0-9]{64}(?:\.part)?$/
function musicName(track, key) {
  function label(value, limit) {
    if (typeof value !== 'string') return ''
    const clean = value.normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, ' ')
      .replace(/\s+/g, ' ').trim().replace(/^\.+/, '')
    return Array.from(clean).slice(0, limit).join('').replace(/[ .]+$/, '')
  }
  const artist = label(track.artist, 18)
  const title = label(track.title, 32) || '未命名歌曲'
  const name = artist ? title + ' - ' + artist : title
  const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i.test(name)
  const extension = knownFormat(track) || 'audio'
  return (reserved ? '_' : '') + name + ' [ot-' + key.slice(0, 20) + '].' + extension
}

// Older lightweight track records can omit the extension. Read only the container header.
function recoverFormat(track, file) {
  if (knownFormat(track)) return track
  const header = Buffer.alloc(64)
  let fd, length
  try {
    fd = fs.openSync(file, 'r')
    length = fs.readSync(fd, header, 0, header.length, 0)
  } catch (error) {
    if (['EACCES', 'EBUSY', 'ENOENT', 'EPERM'].includes(error.code)) return track
    throw error
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
  const bytes = header.subarray(0, length)
  const prefix = bytes.toString('latin1')
  let format
  if (prefix.startsWith('fLaC')) format = 'flac'
  else if (prefix.startsWith('OggS')) format = prefix.includes('OpusHead') ? 'opus' : 'ogg'
  else if (/^(RIFF|RF64)[\s\S]{4}WAVE/.test(prefix)) format = 'wav'
  else if (/^FORM[\s\S]{4}(AIFF|AIFC)/.test(prefix)) format = 'aiff'
  else if (prefix.slice(4, 8) === 'ftyp') format = 'm4a'
  else if (prefix.startsWith('MAC ')) format = 'ape'
  else if (bytes[0] === 0xff && (bytes[1] & 0xf6) === 0xf0) format = 'aac'
  else if (prefix.startsWith('ID3') || (bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 6))) format = 'mp3'
  return format ? { ...track, format } : track
}

function renameAudio(dir, from, to) {
  if (from === to) return to
  try {
    fs.renameSync(path.join(dir, from), path.join(dir, to))
    return to
  } catch (error) {
    // Index an in-use file under its current name and retry the rename on the next open.
    if (['EACCES', 'EBUSY', 'EPERM'].includes(error.code)) return from
    if (error.code === 'ENOENT') return to
    throw error
  }
}

function validTrack(track) {
  return track && !track.source && validId(track.id) && typeof track.mediaRevision === 'string'
    && track.mediaRevision.length > 0 && Number.isSafeInteger(track.size) && track.size > 0
}

function createOffline({ root, fetchTrack, onChange }) {
  let current = null
  let accountChange = Promise.resolve()
  let tick = 0
  function notify(immediate = true) {
    if (!immediate && Date.now() - tick < 500) return
    tick = Date.now()
    onChange()
  }
  function commit(s) {
    const temp = path.join(s.dir, 'index.tmp')
    fs.writeFileSync(temp, JSON.stringify(s.data), { mode: 0o600 })
    fs.renameSync(temp, path.join(s.dir, 'index.json'))
    notify()
  }
  const filename = (s, entry) => path.join(s.dir, s.names.get(entry.track.id))
  const partial = (s, entry) => path.join(s.dir, mediaKey(entry.track) + '.part')
  function checkCompleted(s, e) {
    if (e.complete && byteSize(filename(s, e)) !== e.track.size) {
      e.complete = false
      e.received = byteSize(partial(s, e))
    }
  }
  const held = (s, entry) => entry.manual || Object.values(s.data.playlists).some(p => p.trackIds.includes(entry.track.id))
  function erase(s, entry) {
    const file = filename(s, entry)
    fs.rmSync(file, { force: true })
    fs.rmSync(partial(s, entry), { force: true })
    s.names.delete(entry.track.id)
    delete s.data.entries[entry.track.id]
  }
  function usage(s) {
    return Object.values(s.data.entries).reduce((n, e) => n + (e.complete ? e.track.size : e.received || 0), 0)
  }
  function trim(s, extra, exclude) {
    let used = usage(s)
    const limit = s.data.limitGb * GB
    if (used + extra <= limit) return true
    const candidates = Object.values(s.data.entries)
      .filter(e => !held(s, e) && e !== exclude && e !== s.writing && e.track.id !== s.playing)
      .sort((a, b) => a.touched - b.touched)
    for (const item of candidates) {
      used -= item.complete ? item.track.size : item.received || 0
      erase(s, item)
      if (used + extra <= limit) break
    }
    return used + extra <= limit
  }
  function openAccount(id) {
    const dir = path.join(root, digest(id))
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const index = path.join(dir, 'index.json')
    const data = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8'))
      : { entries: {}, playlists: {}, limitGb: 2 }
    const files = fs.readdirSync(dir, { withFileTypes: true }).filter(item => item.isFile())
    const named = new Map()
    for (const { name } of files) {
      const key = nameKey(name)
      if (key) named.set(key, name)
    }
    const expected = new Set(), names = new Map()
    for (const entry of Object.values(data.entries)) {
      const key = mediaKey(entry.track)
      const originalName = musicName(entry.track, key)
      // A crash between a name change and the index write can leave the previous title on disk.
      const existing = [named.get(key.slice(0, 20)), originalName, key].find(name =>
        name && byteSize(path.join(dir, name)) === entry.track.size)
      if (existing) entry.track = recoverFormat(entry.track, path.join(dir, existing))
      const target = musicName(entry.track, key)
      const name = existing ? renameAudio(dir, existing, target) : target
      names.set(entry.track.id, name)
      expected.add(name)
      if (existing) expected.add(existing) // A case-only rename still addresses the same file on Windows.
      entry.complete = !!existing
      if (!existing) expected.add(key + '.part')
      entry.received = existing ? entry.track.size : byteSize(path.join(dir, key + '.part'))
      delete entry.error
    }
    for (const { name } of files) {
      if (!expected.has(name) && (legacyAudio.test(name) || nameKey(name))) fs.rmSync(path.join(dir, name), { force: true })
    }
    return { id, dir, data, names, controller: new AbortController(), playlistReads: new Map() }
  }
  async function switchAccount(id) {
    if ((current?.id ?? null) === id) return
    const old = current
    current = null
    if (old) {
      old.controller.abort()
      await old.worker?.catch(() => {})
      commit(old)
    }
    if (id) current = openAccount(id)
    notify()
  }
  function setAccount(id) {
    accountChange = accountChange.catch(() => {}).then(() => switchAccount(id || null))
    return accountChange
  }
  function account() {
    if (!current) throw Error('请先登录')
    return current
  }
  function ensureCurrent(s) {
    if (s !== current) throw Error('账户已切换')
  }
  function put(s, track) {
    if (!validTrack(track)) return null
    let e = s.data.entries[track.id]
    const manual = e?.manual ?? false
    if (e && e.track.mediaRevision !== track.mediaRevision) {
      erase(s, e)
      e = null
    }
    if (!e) e = s.data.entries[track.id] = { track, manual, complete: false, received: 0, touched: Date.now() }
    checkCompleted(s, e)
    if (!knownFormat(track) && knownFormat(e.track)) track = { ...track, format: e.track.format }
    const name = musicName(track, mediaKey(track))
    const previous = s.names.get(track.id)
    s.names.set(track.id, e.complete && previous ? renameAudio(s.dir, previous, name) : name)
    e.track = track
    delete e.discard
    return e
  }
  async function json(s, route) {
    const signal = s.controller.signal
    const response = await fetchTrack(route, { signal })
    ensureCurrent(s)
    signal.throwIfAborted()
    if (!response.ok) {
      const problem = Error('无法读取离线内容（' + response.status + '）')
      problem.status = response.status
      throw problem
    }
    const result = await response.json()
    ensureCurrent(s)
    signal.throwIfAborted()
    return result
  }
  async function download(s, e) {
    const part = partial(s, e)
    const total = e.track.size
    let offset = byteSize(part)
    if (offset > total) { fs.truncateSync(part, 0); offset = 0 }
    e.received = offset
    if (!trim(s, total - offset, e)) throw Error('空间不足，请移除离线歌曲或调高缓存上限')
    if (offset < total) {
      const url = '/api/v1/tracks/' + encodeURIComponent(e.track.id) + '/audio?revision=' + encodeURIComponent(e.track.mediaRevision)
      const response = await fetchTrack(url, { signal: s.controller.signal, headers: offset ? { Range: 'bytes=' + offset + '-' } : {} })
      ensureCurrent(s)
      if (s.data.entries[e.track.id] !== e) { await response.body?.cancel(); return }
      if (response.status === 200) offset = 0
      else if (response.status !== 206 || response.headers.get('content-range') !== 'bytes ' + offset + '-' + (total - 1) + '/' + total) {
        await response.body?.cancel()
        throw Error('音频下载失败（' + response.status + '）')
      }
      if (!response.body) throw Error('下载内容为空')
      const fd = fs.openSync(part, offset ? 'a' : 'w', 0o600)
      try {
        for await (const chunk of response.body) {
          ensureCurrent(s)
          if (s.data.entries[e.track.id] !== e || e.discard) return
          if (offset + chunk.length > total) throw Error('音频长度不符')
          let written = 0
          while (written < chunk.length) written += fs.writeSync(fd, chunk, written, chunk.length - written)
          offset += chunk.length
          e.received = offset
          notify(false)
        }
        fs.fsyncSync(fd)
      } finally { fs.closeSync(fd) }
    }
    ensureCurrent(s)
    if (s.data.entries[e.track.id] !== e || e.discard) return
    if (byteSize(part) !== total) throw Error('下载已中断，联网后继续')
    e.track = recoverFormat(e.track, part)
    s.names.set(e.track.id, musicName(e.track, mediaKey(e.track)))
    fs.renameSync(part, filename(s, e))
    e.received = total
    e.complete = true
    e.touched = Date.now()
    delete e.error
  }
  function schedule(s) {
    if (s !== current || s.worker || s.controller.signal.aborted) return
    s.worker = (async () => {
      while (s === current && !s.controller.signal.aborted) {
        const e = Object.values(s.data.entries).find(x => !x.complete && !x.error && !x.discard)
        if (!e) break
        s.writing = e
        try { await download(s, e) }
        catch (error) { if (s === current) e.error = error.message || '等待联网后继续' }
        finally { s.writing = null }
        if (s !== current) break
        if (e.discard && s.data.entries[e.track.id] === e && e.track.id !== s.playing) erase(s, e)
        commit(s)
      }
    })().finally(() => { s.worker = null
      if (s === current && !s.controller.signal.aborted && Object.values(s.data.entries).some(x => !x.complete && !x.error && !x.discard)) schedule(s)
    })
  }
  function prune(s, ids) {
    for (const id of ids) {
      const e = s.data.entries[id]
      if (!e || held(s, e)) continue
      if (s.writing === e || s.playing === id) e.discard = true
      else erase(s, e)
    }
  }
  async function saveTrack(id) {
    if (!validId(id)) throw Error('无效曲目')
    const s = account()
    const track = await json(s, '/api/v1/tracks/' + encodeURIComponent(id))
    ensureCurrent(s)
    const e = track?.id === id && put(s, track)
    if (!e) throw Error('这首歌无法离线保存')
    e.manual = true
    delete e.error
    commit(s); schedule(s)
  }
  function removeTrack(id) {
    const s = account(), e = s.data.entries[id]
    if (!e) return
    e.manual = false
    prune(s, [id])
    commit(s)
    retry(s)
  }
  async function readPlaylist(s, id, newSubscription) {
    if (!validId(id)) throw Error('无效歌单')
    const seq = Symbol()
    s.playlistReads.set(id, seq)
    let p
    try { p = await json(s, '/api/v1/playlists/' + encodeURIComponent(id)) }
    catch (err) {
      if (s === current && !newSubscription && err.status === 404 && s.playlistReads.get(id) === seq) { removePlaylist(id); return }
      throw err
    }
    if (s.playlistReads.get(id) !== seq) return
    const previous = s.data.playlists[id]?.trackIds || []
    const members = new Set((p.trackIds || []).filter(validId))
    s.data.playlists[id] = { id, name: p.name, trackIds: [...members] }
    const refreshed = []
    for (const track of p.tracks || []) {
      if (members.has(track.id) && put(s, track)) refreshed.push(track.id)
    }
    prune(s, previous.filter(old => !members.has(old)))
    commit(s)
    return refreshed
  }
  async function savePlaylist(id) {
    const s = account()
    await readPlaylist(s, id, true)
    retry(s)
  }
  function removePlaylist(id) {
    const s = account()
    s.playlistReads.delete(id)
    const ids = s.data.playlists[id]?.trackIds || []
    delete s.data.playlists[id]
    prune(s, ids)
    commit(s)
    retry(s)
  }
  function retry(s) {
    for (const e of Object.values(s.data.entries)) delete e.error
    schedule(s)
  }
  async function syncPlaylists() {
    const s = account()
    if (s.sync) { s.resync = true; return s.sync }
    s.sync = (async () => {
      do {
        s.resync = false
        const refreshed = new Set()
        for (const id of Object.keys(s.data.playlists)) {
          if (s !== current || s.controller.signal.aborted) return
          if (!s.data.playlists[id]) continue
          const tracks = await readPlaylist(s, id, false).catch(() => null)
          for (const trackId of tracks || []) refreshed.add(trackId)
        }
        for (const entry of Object.values(s.data.entries)) {
          if (s !== current || s.controller.signal.aborted) return
          if (!entry.manual || refreshed.has(entry.track.id)) continue
          const track = await json(s, '/api/v1/tracks/' + encodeURIComponent(entry.track.id)).catch(() => null)
          if (track?.id === entry.track.id && s.data.entries[track.id] === entry && entry.manual) put(s, track)
        }
        if (s === current) commit(s)
      } while (s.resync && s === current)
      if (s === current) retry(s)
    })().finally(() => { s.sync = null })
    return s.sync
  }
  function snapshot() {
    const s = account(), entries = Object.values(s.data.entries)
    for (const e of entries) checkCompleted(s, e)
    return {
      storagePath: s.dir,
      tracks: entries.filter(e => e.complete && !e.discard).sort((a,b) => b.touched - a.touched).map(e => ({ ...e.track, offline: true })),
      pinnedIds: entries.filter(e => e.manual).map(e => e.track.id),
      pending: entries.filter(e => !e.complete && !e.discard).map(e => ({ id: e.track.id, title: e.track.title, received: e.received, total: e.track.size, error: e.error })),
      playlists: Object.values(s.data.playlists), usedBytes: usage(s), limitGb: s.data.limitGb,
      limitBytes: s.data.limitGb * GB, playingOffline: !!s.playing && !!s.data.entries[s.playing]?.complete,
    }
  }
  function setLimit(gb) {
    const s = account()
    if (!limits.includes(gb)) throw Error('无效缓存上限')
    const reserved = Object.values(s.data.entries).reduce((bytes, entry) => {
      const protectedEntry = held(s, entry) || entry === s.writing || entry.track.id === s.playing
      return bytes + (protectedEntry ? entry.track.size : 0)
    }, 0)
    if (gb < s.data.limitGb && reserved > gb * GB) throw Error('已保存或正在使用的歌曲超过此上限，请先移除部分歌曲')
    s.data.limitGb = gb
    trim(s, 0); commit(s); retry(s)
  }
  async function clear() {
    const s = account()
    s.controller.abort()
    await s.worker
    ensureCurrent(s)
    s.controller = new AbortController()
    s.playlistReads.clear()
    s.data.playlists = {}
    s.playing = null
    for (const e of Object.values(s.data.entries)) erase(s, e)
    commit(s)
  }
  function protect(track) {
    const s = account(), previous = s.playing
    s.playing = track?.id ?? null
    if (previous !== s.playing && s.data.entries[previous]?.discard) prune(s, [previous])
    if (previous !== s.playing) { trim(s, 0); commit(s) }
  }
  async function trackFinished(track) {
    if (!validId(track?.id) || track.source || track.offline) return
    const s = account()
    const resolved = validTrack(track) ? track : await json(s, '/api/v1/tracks/' + encodeURIComponent(track.id))
    ensureCurrent(s)
    if (resolved?.id !== track.id) return
    const e = put(s, resolved)
    if (!e) return
    e.touched = Date.now()
    delete e.error
    commit(s); schedule(s)
  }
  function respond(request) {
    const url = new URL(request.url)
    const match = /^\/api\/v1\/tracks\/([\w-]+)\/audio$/.exec(url.pathname)
    if (!match || !current || !['GET','HEAD'].includes(request.method)) return null
    const s = current, e = s.data.entries[match[1]]
    if (!e?.complete || e.track.mediaRevision !== url.searchParams.get('revision')) return null
    const total = e.track.size, file = filename(s, e)
    checkCompleted(s, e)
    if (!e.complete) { commit(s); return null }
    let start = 0, end = total - 1
    const headers = new Headers({ 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, no-store',
      'Content-Type': audioTypes[knownFormat(e.track)] || 'application/octet-stream' })
    const range = request.headers.get('range')
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (m && (m[1] || m[2])) {
        if (m[1]) { start = Number(m[1]); end = m[2] ? Math.min(end, Number(m[2])) : end }
        else start = Math.max(0, total - Number(m[2]))
      } else start = total
      if (!Number.isSafeInteger(start) || start >= total || start > end) {
        headers.set('Content-Range', 'bytes */' + total)
        return new Response(null, { status: 416, headers })
      }
      headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + total)
    }
    e.touched = Date.now()
    headers.set('Content-Length', String(end - start + 1))
    let body = null
    if (request.method === 'GET') {
      const stream = fs.createReadStream(file, { start, end })
      const stop = () => stream.destroy()
      const signal = s.controller.signal
      signal.addEventListener('abort', stop, { once: true })
      stream.on('close', () => signal.removeEventListener('abort', stop))
      body = Readable.toWeb(stream)
    }
    return new Response(body, { status: range ? 206 : 200, headers })
  }
  return { setAccount, snapshot, protect, clear, setLimit, trackFinished, saveTrack, removeTrack, savePlaylist, removePlaylist, syncPlaylists, respond }
}

module.exports = { createOffline }
