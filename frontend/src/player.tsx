import { desktop } from './windows'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, errorText } from './api'
import { audioPath, MODE_ORDER, trackKey, trackPath, type EntityKind, type EntityRef, type PlayMode, type Track } from './model'
import { fromNativeMode, isAndroid, MOBILE_TRACK_MEDIA, native, toNativeMode, toNativeTrack, type NativePlaybackState } from './platform'

interface Playback {
  track?: Track
  queue: Track[]
  index: number
  mode: PlayMode
  playing: boolean
  pending: boolean
  nativePlaybackStarted: boolean
  volume: number
  error: string
  lyricsPath?: string
  start: (items: Track[], index: number, options?: { mode?: PlayMode; offline?: boolean }) => Promise<void>
  playTrack: (items: Track[], index: number, options?: { offline?: boolean }) => Promise<void>
  stop: () => void
  toggle: () => void
  previous: () => void
  next: () => void
  skipTime: (delta: number) => void
  seek: (positionMs: number) => void
  setVolume: (volume: number) => void
  changeMode: (mode: PlayMode) => void
  remove: (index: number) => void
  clearUpcoming: () => void
  replaceTrack: (track: Track) => void
  jump: (index: number) => void
}

const PlaybackContext = createContext<Playback | null>(null)
const ProgressContext = createContext({ positionMs: 0, durationMs: 0 })
const WEB_KEY = 'mymusic:web-playback'
function savedWeb(userId: string): { queue: Track[]; index: number; position: number; order?: number[] } | undefined {
  if (isAndroid) return
  try {
    const value = JSON.parse(localStorage.getItem(WEB_KEY + ':' + userId) ?? 'null')
    if (Array.isArray(value?.queue) && value.queue[value.index]?.id && Number.isFinite(value.position)) return value
  } catch { /* Storage can be unavailable. */ }
}
const MODE_KEY = 'mymusic:mode'
const VOLUME_KEY = 'mymusic:volume'
const NATIVE_QUEUE_KEY = 'mymusic:native-queue'
const ONLINE_TIMEOUT_MS = 8_000
const ONLINE_FAILURE = '播放失败'

interface OnlineAttempt {
  track: Track
  resumeAt: number
  excluded: string[]
  quality?: string
  path?: string
  controller: AbortController
  deadline?: number
  timer?: ReturnType<typeof setTimeout>
  state: 'starting' | 'playing' | 'paused' | 'failed'
}

function savedMode(userId: string) {
  const value = localStorage.getItem(MODE_KEY + ':' + userId) as PlayMode
  return MODE_ORDER.includes(value) ? value : 'sequential'
}

function savedVolume() {
  if (isAndroid || matchMedia('(max-width: 760px)').matches) return 1
  const raw = localStorage.getItem(VOLUME_KEY)
  const volume = raw === null ? 0.85 : Number(raw)
  return Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 0.85
}

function savedQueue(userId: string): Track[] {
  if (!isAndroid) return []
  try {
    const queue: unknown = JSON.parse(localStorage.getItem(NATIVE_QUEUE_KEY + ':' + userId) ?? '[]')
    if (Array.isArray(queue) && queue.every((item) => typeof item?.id === 'string')) return queue
  } catch {
    localStorage.removeItem(NATIVE_QUEUE_KEY + ':' + userId)
  }
  return []
}

function playbackOrder(length: number, current: number, mode: PlayMode) {
  const order = Array.from({ length }, (_, index) => index)
  if (mode !== 'shuffle') return order
  order.splice(current, 1)
  for (let i = order.length - 1; i > 0; i--) {
    const random = Math.floor(Math.random() * (i + 1))
    const selected = order[i]!
    order[i] = order[random]!
    order[random] = selected
  }
  return [current, ...order]
}

export function PlaybackProvider({ children, offline, userId }: { children: ReactNode; offline: boolean; userId: string }) {
  const restored = useRef<ReturnType<typeof savedWeb> | null>(null)
  const [queue, setQueue] = useState(() => { restored.current = savedWeb(userId); return restored.current?.queue ?? savedQueue(userId) })
  const queueRef = useRef(queue)
  const [index, setIndex] = useState(restored.current?.index ?? -1)
  const indexRef = useRef(index)
  const order = useRef<number[]>(restored.current?.order ?? playbackOrder(queue.length, index, savedMode(userId)))
  const [mode, setMode] = useState(() => savedMode(userId))
  const modeRef = useRef(mode)
  const [nativeOrder, setNativeOrder] = useState<number[]>()
  const [volume, setVolumeState] = useState(savedVolume)
  const [playing, setPlaying] = useState(false)
  const [pending, setPending] = useState(false)
  const [nativePlaybackStarted, setNativePlaybackStarted] = useState(false)
  const [positionMs, setPosition] = useState(restored.current?.position ?? 0)
  const [durationMs, setDuration] = useState(queue[index]?.durationMs ?? 0)
  const clock = useRef({ positionMs, durationMs })
  clock.current = { positionMs, durationMs }
  const restorePosition = useRef(restored.current?.position ?? 0)
  const lastSave = useRef(0)
  const [error, setError] = useState('')
  const [onlineLyrics, setOnlineLyrics] = useState<string>()
  const audio = useRef<HTMLAudioElement>(null)
  const online = useRef<OnlineAttempt | undefined>(undefined)
  const selection = useRef<{ key: string } | undefined>(undefined)
  const generation = useRef(0)
  const preferenceGeneration = useRef(0)
  const modeWrites = useRef<Promise<unknown>>(Promise.resolve())
  const recorded = useRef(false)
  const nativeOffline = useRef(false)
  const track = queue[index]
  useEffect(() => {
    if (!desktop) return
    const bridge = desktop
    void bridge.protect(track && !track.source ? track : null).catch(() => {})
    return () => { void bridge.protect(null).catch(() => {}) }
  }, [track])
  const lyricsPath = track
    ? track.lyricsUrl ?? (track.source ? onlineLyrics : trackPath(track.id, 'lyrics'))
    : undefined

  const applyMode = useCallback((value: PlayMode) => {
    if (modeRef.current !== value && indexRef.current >= 0) {
      order.current = playbackOrder(queueRef.current.length, indexRef.current, value)
    }
    modeRef.current = value
    setMode(value)
    localStorage.setItem(MODE_KEY + ':' + userId, value)
  }, [userId])

  useEffect(() => {
    if (offline) return
    let active = true
    function refreshPreference() {
      const revision = preferenceGeneration.current
      void modeWrites.current.then(() => api.preferences()).then(({ mode: saved }) => {
        if (!active || revision !== preferenceGeneration.current || !MODE_ORDER.includes(saved)) return
        applyMode(saved)
        if (isAndroid) void native.control({ action: 'mode', mode: toNativeMode(saved) }).catch(() => undefined)
      }).catch(() => undefined)
    }
    refreshPreference()
    window.addEventListener('focus', refreshPreference)
    return () => {
      active = false
      window.removeEventListener('focus', refreshPreference)
    }
  }, [applyMode, offline])

  useEffect(() => {
    if (!isAndroid) return
    let active = true
    const applyState = (state: NativePlaybackState) => {
      if (!active) return
      if (!state.trackId) setNativePlaybackStarted(false)
      const attempt = online.current
      const requestedStream = attempt && attempt.path !== undefined && state.streamPath === attempt.path
      if (attempt && !requestedStream && (attempt.state !== 'playing' || attempt.deadline !== undefined)) return
      if (state.offlineOnly !== undefined) nativeOffline.current = state.offlineOnly
      let items = queueRef.current
      if (state.queueIds && state.queueIds.length < items.length) {
        const byId = new Map(items.map(item => [item.id, item]))
        const remaining = state.queueIds.flatMap(id => byId.get(id) ?? [])
        if (remaining.length === state.queueIds.length) {
          queueRef.current = items = remaining
          setQueue(remaining)
          try { localStorage.setItem(NATIVE_QUEUE_KEY + ':' + userId, JSON.stringify(remaining)) }
          catch { /* Playback remains usable when storage is full. */ }
        }
      }
      const candidate = items[state.index]
      const nextIndex = state.trackId
        ? candidate?.id === state.trackId ? state.index : items.findIndex((item) => item.id === state.trackId)
        : -1
      indexRef.current = nextIndex
      setIndex(nextIndex)
      setPlaying(state.playing && attempt?.state !== 'failed')
      setPosition(state.positionMs)
      setDuration(state.durationMs)
      setVolumeState(state.volume)
      if (state.trackId) applyMode(fromNativeMode(state.mode))
      setNativeOrder(previous => previous?.join(',') === state.queueOrder?.join(',') ? previous : state.queueOrder)
      if (requestedStream && attempt.state !== 'failed') {
        if (state.error) recoverOnline(attempt)
        else if (state.playing) onlinePlaying(attempt)
        else if (state.buffering && state.playWhenReady) waitForOnline(attempt)
        else if (!state.playWhenReady && attempt.state === 'playing') {
          finishOnlineWait(attempt)
          attempt.state = 'paused'
        }
      } else if (state.error && !attempt) setError('这首歌曲暂时无法播放')
      if (nextIndex >= 0 && state.playing && !state.error && (!attempt || (requestedStream && attempt.state === 'playing'))) {
        setNativePlaybackStarted(true)
      }
    }
    let receivedEvent = false
    const listener = native.addListener('playbackState', state => {
      receivedEvent = true
      applyState(state)
    })
    void native.getPlaybackState().then(state => {
      if (!receivedEvent) applyState(state)
    }).catch(() => undefined)
    return () => {
      active = false
      void listener.then((handle) => handle.remove()).catch(() => undefined)
    }
  }, [applyMode, userId])

  useEffect(() => {
    const width = matchMedia('(max-width: 760px)')
    function syncVolume() {
      if (!audio.current) return
      const value = savedVolume()
      audio.current.volume = value
      setVolumeState(value)
    }
    syncVolume()
    width.addEventListener('change', syncVolume)
    return () => {
      width.removeEventListener('change', syncVolume)
      const attempt = online.current
      if (attempt) {
        clearTimeout(attempt.timer)
        attempt.controller.abort()
        online.current = undefined
      }
    }
  }, [])

  function saveWeb() {
    if (isAndroid || indexRef.current < 0) return
    try {
      localStorage.setItem(WEB_KEY + ':' + userId, JSON.stringify({
        queue: queueRef.current, index: indexRef.current,
        order: order.current, position: clock.current.positionMs,
      }))
    } catch { /* Playback remains usable when storage is full. */ }
  }

  useEffect(() => {
    if (isAndroid) return
    window.addEventListener('pagehide', saveWeb)
    return () => window.removeEventListener('pagehide', saveWeb)
  }, [])

  function changeMode(value: PlayMode) {
    applyMode(value)
    preferenceGeneration.current += 1
    if (isAndroid) void native.control({ action: 'mode', mode: toNativeMode(value) }).catch(() => undefined)
    if (!offline) {
      modeWrites.current = modeWrites.current.then(() => api.setMode(value)).catch(() => undefined)
    }
  }

  function finishOnlineWait(attempt: OnlineAttempt) {
    clearTimeout(attempt.timer)
    attempt.timer = undefined
    attempt.deadline = undefined
    setPending(false)
  }

  function discardOnlineAttempt() {
    const attempt = online.current
    if (!attempt) return
    online.current = undefined
    finishOnlineWait(attempt)
    attempt.controller.abort()
  }

  function unloadWebAudio() {
    const player = audio.current
    if (!player) return
    player.pause()
    player.removeAttribute('src')
    player.load()
  }

  function failOnline(attempt: OnlineAttempt) {
    if (online.current !== attempt || attempt.state === 'failed') return
    attempt.state = 'failed'
    attempt.controller.abort()
    finishOnlineWait(attempt)
    setPlaying(false)
    setError(ONLINE_FAILURE)
    if (!isAndroid) unloadWebAudio()
    else void native.control({ action: 'pause' }).catch(() => undefined)
  }

  function waitForOnline(attempt: OnlineAttempt) {
    if (online.current !== attempt || attempt.deadline !== undefined || attempt.state === 'failed') return
    attempt.deadline = performance.now() + ONLINE_TIMEOUT_MS
    attempt.timer = setTimeout(() => failOnline(attempt), ONLINE_TIMEOUT_MS)
    setPending(true)
  }

  function onlinePlaying(attempt: OnlineAttempt) {
    if (attempt.state === 'paused' || attempt.state === 'failed') return
    if (attempt.deadline !== undefined && performance.now() >= attempt.deadline) {
      failOnline(attempt)
      return
    }
    attempt.state = 'playing'
    finishOnlineWait(attempt)
  }

  async function loadNative(items: Track[], selected: number, positionMs = 0) {
    localStorage.setItem(NATIVE_QUEUE_KEY + ':' + userId, JSON.stringify(items))
    await native.playQueue({
      items: items.map(toNativeTrack), startIndex: selected, mode: toNativeMode(modeRef.current),
      offlineOnly: nativeOffline.current, positionMs,
    })
  }

  async function loadOnline(attempt: OnlineAttempt) {
    const { track, controller } = attempt
    let streamPath: string | undefined
    try {
      const preview = await api.preview(track.id, track.source!, attempt.excluded, controller.signal)
      if (online.current !== attempt || controller.signal.aborted) return
      if (attempt.deadline !== undefined && performance.now() >= attempt.deadline) {
        failOnline(attempt)
        return
      }
      attempt.quality = preview.quality
      // Bind media events to this load, including an explicit retry of the same quality.
      streamPath = preview.audioUrl + (preview.audioUrl.includes('?') ? '&' : '?') + 'attempt=' + (++generation.current)
      attempt.path = streamPath
      setOnlineLyrics(preview.lyricsUrl)
      if (isAndroid) {
        const selected = indexRef.current
        const items = queueRef.current.map((item, index) => index === selected
          ? { ...item, audioUrl: streamPath, lyricsUrl: preview.lyricsUrl } : item)
        queueRef.current = items
        setQueue(items)
        await loadNative(items, selected, attempt.resumeAt)
      } else {
        const player = audio.current
        if (!player) return
        player.src = streamPath
        if (attempt.resumeAt) player.currentTime = attempt.resumeAt / 1000
        saveWeb()
        await player.play()
      }
    } catch (cause) {
      if (online.current !== attempt || controller.signal.aborted || attempt.path !== streamPath) return
      if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
        finishOnlineWait(attempt)
        attempt.state = 'paused'
        setError('轻点播放以继续')
      } else {
        recoverOnline(attempt)
      }
    }
  }

  function recoverOnline(attempt: OnlineAttempt) {
    if (online.current !== attempt || attempt.state === 'failed' || attempt.state === 'paused') return
    const quality = attempt.quality
    if (!quality || attempt.excluded.includes(quality) || attempt.excluded.length >= 64 ||
        (attempt.deadline !== undefined && performance.now() >= attempt.deadline)) {
      failOnline(attempt)
      return
    }
    if (attempt.state === 'playing') attempt.resumeAt = clock.current.positionMs
    attempt.state = 'starting'
    attempt.quality = undefined
    attempt.path = undefined
    attempt.excluded.push(quality)
    waitForOnline(attempt)
    if (!isAndroid) unloadWebAudio()
    void loadOnline(attempt)
  }

  function startOnline(track: Track, resumeAt: number) {
    discardOnlineAttempt()
    const attempt: OnlineAttempt = {
      track, resumeAt, excluded: [], controller: new AbortController(), state: 'starting',
    }
    online.current = attempt
    setError('')
    setPlaying(false)
    if (isAndroid) void native.control({ action: 'pause' }).catch(() => undefined)
    waitForOnline(attempt)
    return loadOnline(attempt)
  }

  async function playWeb(items: Track[], itemIndex: number, resumeAt = 0) {
    const player = audio.current
    const current = items[itemIndex]
    if (!player || !current) return

    discardOnlineAttempt()
    const requestId = ++generation.current
    unloadWebAudio()
    indexRef.current = itemIndex
    setIndex(itemIndex)
    restorePosition.current = 0
    clock.current.positionMs = resumeAt
    setPosition(resumeAt)
    setDuration(current.durationMs ?? 0)
    setError('')
    setOnlineLyrics(undefined)
    recorded.current = false
    if (current.source) {
      saveWeb()
      await startOnline(current, resumeAt)
      return
    }
    setPending(true)
    try {
      player.src = audioPath(current)
      if (resumeAt) player.currentTime = resumeAt / 1000
      restorePosition.current = 0
      saveWeb()
      await player.play()
    } catch (cause) {
      if (requestId !== generation.current) return
      if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
        setError('轻点播放以继续')
      } else {
        setError(errorText(cause, '这首歌曲暂时无法播放'))
      }
    } finally {
      if (requestId === generation.current) setPending(false)
    }
  }

  async function playSelection(target: Track, play: () => Promise<void>) {
    if (!isAndroid && !matchMedia(MOBILE_TRACK_MEDIA).matches) return play()

    const current = queueRef.current[indexRef.current]
    const key = trackKey(target)
    const retryWithoutDock = isAndroid && !nativePlaybackStarted && Boolean(error)
    if (key === selection.current?.key || (!selection.current && current && key === trackKey(current) && !retryWithoutDock)) return

    const request = { key }
    selection.current = request
    try { await play() }
    finally { if (selection.current === request) selection.current = undefined }
  }

  async function start(items: Track[], itemIndex: number, options?: { mode?: PlayMode; offline?: boolean }) {
    const current = items[itemIndex]
    if (!current) return
    const selectedMode = options?.mode ?? modeRef.current
    if (options?.mode) changeMode(selectedMode)
    const unique = [...new Map(items.map((item) => [trackKey(item), item])).values()]
    const selected = unique.findIndex((item) => trackKey(item) === trackKey(current))
    queueRef.current = unique
    setQueue(unique)
    order.current = playbackOrder(unique.length, selected, selectedMode)

    if (!isAndroid) {
      await playWeb(unique, selected)
      return
    }

    discardOnlineAttempt()
    const requestId = ++generation.current
    nativeOffline.current = options?.offline ?? offline
    indexRef.current = selected
    setIndex(selected)
    setPosition(0)
    setDuration(current.durationMs ?? 0)
    setError('')
    setOnlineLyrics(undefined)
    if (current.source) {
      await startOnline(current, 0)
      return
    }
    setPending(true)
    try {
      await loadNative(unique, selected)
    } catch (cause) {
      if (requestId === generation.current) setError(errorText(cause, '这首歌曲暂时无法播放'))
    } finally {
      if (requestId === generation.current) setPending(false)
    }
  }

  function stop() {
    selection.current = undefined
    discardOnlineAttempt()
    generation.current += 1
    unloadWebAudio()
    if (isAndroid) void native.control({ action: 'stop' }).catch(() => undefined)
    localStorage.removeItem(NATIVE_QUEUE_KEY + ':' + userId)
    localStorage.removeItem(WEB_KEY + ':' + userId)
    queueRef.current = []
    indexRef.current = -1
    setQueue([])
    setIndex(-1)
    setPending(false)
    setPlaying(false)
    setNativePlaybackStarted(false)
    setPosition(0)
    setDuration(0)
    setError('')
  }

  function toggle() {
    const current = queueRef.current[indexRef.current]
    if (!current) return
    if (current.source) {
      const attempt = online.current
      if (attempt?.deadline !== undefined) {
        attempt.state = 'paused'
        attempt.controller.abort()
        finishOnlineWait(attempt)
        if (isAndroid) void native.control({ action: 'pause' }).catch(() => undefined)
        else unloadWebAudio()
        setPlaying(false)
        return
      }
      if (!attempt || attempt.state === 'failed' || attempt.controller.signal.aborted) {
        if (isAndroid) void startOnline(current, clock.current.positionMs)
        else void playWeb(queueRef.current, indexRef.current, clock.current.positionMs)
        return
      }
      if (attempt.state === 'paused') {
        attempt.state = 'starting'
        waitForOnline(attempt)
        setError('')
        const play = isAndroid ? native.control({ action: 'play' }) : audio.current?.play()
        void play?.catch(cause => {
          if (online.current !== attempt || attempt.controller.signal.aborted) return
          if (cause instanceof DOMException && cause.name === 'NotAllowedError') {
            finishOnlineWait(attempt)
            attempt.state = 'paused'
            setError('轻点播放以继续')
          } else recoverOnline(attempt)
        })
        return
      }
    }
    if (pending) return
    if (isAndroid) {
      if (error) void start(queueRef.current, indexRef.current, { offline: nativeOffline.current })
      else void native.control({ action: 'toggle' }).catch(() => setError('暂时无法控制播放'))
      return
    }
    const player = audio.current
    if (!player) return
    if (!player.paused) {
      player.pause()
      return
    }
    if (!player.hasAttribute('src') || player.error) {
      void playWeb(queueRef.current, indexRef.current, restorePosition.current)
      return
    }
    setError('')
    void player.play().catch(() => setError('这首歌曲暂时无法播放'))
  }

  function seek(nextPosition: number) {
    if (!track || !Number.isFinite(nextPosition)) return
    const value = Math.max(0, Math.min(clock.current.durationMs, nextPosition))
    if (isAndroid) {
      void native.control({ action: 'seek', positionMs: value }).catch(() => undefined)
    } else if (audio.current?.hasAttribute('src')) {
      audio.current.currentTime = value / 1000
    }
    else if (!isAndroid) restorePosition.current = value
    clock.current.positionMs = value
    setPosition(value)
    saveWeb()
  }

  function move(step: number) {
    if (isAndroid) {
      if (online.current && queueRef.current.length > 1) discardOnlineAttempt()
      void native.control({ action: step < 0 ? 'previous' : 'next' }).catch(() => undefined)
      return
    }
    const current = indexRef.current
    const target = order.current[order.current.indexOf(current) + step]
    if (target !== undefined) void playWeb(queueRef.current, target)
    else if (step < 0) seek(0)
  }

  function naturalEnd() {
    const ended = queueRef.current[indexRef.current]
    if (desktop && ended && !ended.source && !ended.offline && !offline) void desktop.trackFinished(ended).catch(() => {})
    if (modeRef.current === 'repeat-one' && audio.current) {
      audio.current.currentTime = 0
      recorded.current = false
      void audio.current.play().catch(() => setError('这首歌曲暂时无法播放'))
    } else {
      move(1)
    }
  }

  function recordPlayback() {
    const current = queueRef.current[indexRef.current]
    if (current?.source) {
      const attempt = online.current
      if (!attempt || audio.current?.getAttribute('src') !== attempt.path || audio.current?.paused ||
          attempt.state === 'paused' || attempt.state === 'failed') return
      onlinePlaying(attempt)
      if (online.current?.state === 'failed') return
    }
    setPlaying(true)
    if (recorded.current || !current) return
    recorded.current = true
    if (desktop && offline) return
    void api.recordPlay(current.id, current.source, userId).then(() => window.dispatchEvent(new Event("mymusic:history"))).catch(() => undefined)
  }

  function setVolume(value: number) {
    if (isAndroid || matchMedia('(max-width: 760px)').matches) return
    setVolumeState(value)
    localStorage.setItem(VOLUME_KEY, String(value))
    if (audio.current) audio.current.volume = value
  }

  async function replaceQueue(items: Track[], selected: number) {
    if (!items[selected]) return
    if (isAndroid) {
      try {
        await native.playQueue({ items: items.map(toNativeTrack), startIndex: selected, mode: toNativeMode(modeRef.current),
          positionMs: clock.current.positionMs, offlineOnly: nativeOffline.current, playing, preserve: true })
      } catch {
        setError('暂时无法更新播放队列')
        return
      }
      localStorage.setItem(NATIVE_QUEUE_KEY + ':' + userId, JSON.stringify(items))
    }
    queueRef.current = items
    indexRef.current = selected
    setQueue(items)
    setIndex(selected)
    order.current = Array.from({ length: items.length }, (_, position) => position)
    saveWeb()
  }

  function queueItems() {
    const items = queueRef.current
    // Once a user edits a shuffled queue, its visible order becomes the actual order.
    if (modeRef.current !== 'shuffle') return [...items]
    const indices = isAndroid ? nativeOrder : order.current
    return indices?.length === items.length ? indices.map(position => items[position]!).filter(Boolean) : [...items]
  }

  useEffect(() => {
    function syncEntity(event: Event) {
      const { kind, previousId, entity } = (event as CustomEvent<{ kind: EntityKind; previousId: string; entity: EntityRef }>).detail
      const reference = { id: entity.id, name: entity.name }
      let changed = false
      const items = queueRef.current.map(item => {
        if (item.source) return item
        if (kind === 'albums' && item.albumRef?.id === previousId) {
          changed = true
          return { ...item, album: entity.name, albumRef: reference }
        }
        if (kind === 'artists' && item.artists?.some(artist => artist.id === previousId)) {
          changed = true
          const artists = [...new Map(item.artists.map(artist => {
            const current = artist.id === previousId ? reference : artist
            return [current.id, current]
          })).values()]
          return { ...item, artists, artist: artists.map(artist => artist.name).join('、') }
        }
        return item
      })
      if (changed) {
        queueRef.current = items
        setQueue(items)
        saveWeb()
      }
    }
    window.addEventListener('mymusic:entity', syncEntity)
    return () => window.removeEventListener('mymusic:entity', syncEntity)
  }, [])

  const context = useMemo<Playback>(() => ({
      track, queue: queueItems(), index: queueItems().findIndex(item => track && trackKey(item) === trackKey(track)), mode, playing, pending, nativePlaybackStarted, volume, error, lyricsPath,
      start, stop, toggle, seek, setVolume, skipTime: delta => seek(clock.current.positionMs + delta),
      playTrack: async (items, target, options) => {
        const selected = items[target]
        if (selected) await playSelection(selected, () => start(items, target, options))
      },
      previous: () => move(-1),
      next: () => move(1),
      changeMode,
      remove: (target) => {
        const items = queueItems(), current = queueRef.current[indexRef.current]
        if (items[target] === current) return
        items.splice(target, 1)
        void replaceQueue(items, items.indexOf(current!))
      },
      clearUpcoming: () => {
        const items = queueItems(), current = queueRef.current[indexRef.current]
        const selected = items.indexOf(current!)
        void replaceQueue(items.slice(0, selected + 1), selected)
      },
      replaceTrack: (updated) => {
        const items = queueRef.current.map(item => !item.source && item.id === updated.id ? { ...item, ...updated } : item)
        queueRef.current = items
        setQueue(items)
        saveWeb()
      },
      jump: (target) => {
        const items = queueItems(), targetIndex = queueRef.current.indexOf(items[target]!)
        if (targetIndex < 0) return
        const selected = queueRef.current[targetIndex]!
        void playSelection(selected, async () => {
          if (!isAndroid) await playWeb(queueRef.current, targetIndex)
          else if (selected.source) await start(queueRef.current, targetIndex)
          else {
            discardOnlineAttempt()
            await native.control({ action: 'jump', positionMs: targetIndex }).catch(() => setError('暂时无法切歌'))
          }
        })
      },
    }), [queue, index, mode, playing, pending, nativePlaybackStarted, volume, error, lyricsPath, offline, nativeOrder])
  const progress = useMemo(() => ({ positionMs, durationMs }), [positionMs, durationMs])

  return (
    <PlaybackContext.Provider value={context}>
      <ProgressContext.Provider value={progress}>{children}</ProgressContext.Provider>
      {!isAndroid && (
        <audio
          ref={audio}
          preload="metadata"
          onPlaying={recordPlayback}
          onPause={(event) => {
            const attempt = online.current
            if (attempt?.state === 'playing' && event.currentTarget.getAttribute('src') === attempt.path && event.currentTarget.paused) {
              attempt.state = 'paused'
              finishOnlineWait(attempt)
            }
            setPlaying(false)
            saveWeb()
          }}
          onWaiting={(event) => {
            const attempt = online.current
            if (attempt?.state === 'playing' && !event.currentTarget.paused && event.currentTarget.getAttribute('src') === attempt.path) {
              waitForOnline(attempt)
            }
          }}
          onEnded={naturalEnd}
          onTimeUpdate={(event) => {
            clock.current.positionMs = event.currentTarget.currentTime * 1000
            setPosition(clock.current.positionMs)
            if (Date.now() - lastSave.current > 2000) { lastSave.current = Date.now(); saveWeb() }
          }}
          onDurationChange={(event) => {
            const seconds = event.currentTarget.duration
            if (Number.isFinite(seconds) && seconds > 0) setDuration(seconds * 1000)
          }}
          onError={(event) => {
            const attempt = online.current
            if (attempt && event.currentTarget.error && event.currentTarget.getAttribute('src') === attempt.path) {
              recoverOnline(attempt)
            } else if (!attempt && event.currentTarget.hasAttribute('src') && event.currentTarget.error) {
              setPlaying(false)
              setError('这首歌曲暂时无法播放')
            }
          }}
        />
      )}
    </PlaybackContext.Provider>
  )
}

export function usePlayback() {
  const context = useContext(PlaybackContext)
  if (!context) throw new Error('PlaybackProvider is required')
  return context
}

export function usePlaybackProgress() { return useContext(ProgressContext) }
