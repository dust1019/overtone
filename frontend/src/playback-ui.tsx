import { useCallback, useEffect, useLayoutEffect, useId, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefObject, type TouchEvent } from 'react'
import { ChevronDown, ChevronRight, ListEnd, ListMusic, Maximize, Pause, Play, Repeat1, Shuffle, SkipBack, SkipForward, Volume2, VolumeX, X } from 'lucide-react'
import { api } from './api'
import { useCollections } from './collections'
import { DownloadButton, OnlineFavoriteButton, useDownload } from './downloads'
import { AlbumLink, ArtistLinks } from './metadata-links'
import { formatMegabytes, formatTime, MODE_LABEL, MODE_ORDER, trackKey, type LyricLine, type Track } from './model'
import { usePlayback, usePlaybackProgress } from './player'
import { PlayingTitle, LyricEditor } from './track-tools'
import { AddButton, Cover, ErrorToast, FavoriteButton, IconButton, Modal, PlayingBars, TrackQuality } from './ui'
import { isAndroid } from './platform'
import { desktop } from './windows'
import { TaskbarPlayerToggle } from './windows-taskbar'
import { reducedPlayerMotion, settleGesture, usePlayerFlight, useQueueMotion } from './player-motion'
import './playing.css'
import { useTrackCrossfade } from './track-content-motion'
import './player-motion.css'

export function useCompactPlayer() {
  const [narrow, setNarrow] = useState(() => matchMedia('(max-width: 760px)').matches)
  useEffect(() => {
    if (isAndroid) return
    const query = matchMedia('(max-width: 760px)')
    const update = () => setNarrow(query.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])
  return isAndroid || narrow
}

function PlayButton({ large = false }: { large?: boolean }) {
  const player = usePlayback()
  const onlinePending = player.pending && Boolean(player.track?.source)
  const Icon = onlinePending || player.playing ? Pause : Play
  return <IconButton label={onlinePending ? '取消加载' : player.playing ? '暂停' : '播放'} className={`play-button${large ? ' large' : ''}`} disabled={!player.track || (player.pending && !onlinePending)} onClick={player.toggle}>
    <Icon size={large ? 25 : 19} fill="currentColor" strokeWidth={1.4} />
  </IconButton>
}

function TrackControls({ large = false }: { large?: boolean }) {
  const player = usePlayback()
  return <>
    <IconButton label="上一首" disabled={!player.track} onClick={player.previous}><SkipBack size={20} fill="currentColor" /></IconButton>
    <PlayButton large={large} />
    <IconButton label="下一首" disabled={!player.track} onClick={player.next}><SkipForward size={20} fill="currentColor" /></IconButton>
  </>
}

function Transport({ large = false, queueButton }: { large?: boolean; queueButton?: ReactNode }) {
  const player = usePlayback()
  const icons = { shuffle: Shuffle, sequential: ListEnd, 'repeat-one': Repeat1 }
  const Mode = icons[player.mode]
  return <div className={`transport${large ? ' transport-large' : ''}`}>
    <IconButton label={MODE_LABEL[player.mode]} className="mode-button" onClick={() => player.changeMode(MODE_ORDER[(MODE_ORDER.indexOf(player.mode) + 1) % MODE_ORDER.length]!)}><Mode size={19} /></IconButton>
    <TrackControls large={large} />
    {queueButton}
  </div>
}

function rangeStyle(value: number, max: number): CSSProperties {
  return { '--range-fill': `${max > 0 ? Math.max(0, Math.min(100, value / max * 100)) : 0}%` } as CSSProperties
}

function Progress({ wideDock = false, compactDock = false }: { wideDock?: boolean; compactDock?: boolean }) {
  const { track, seek } = usePlayback()
  const { positionMs, durationMs } = usePlaybackProgress()
  const elapsed = <span className="elapsed">{formatTime(positionMs)}</span>
  const duration = <span className="duration">{formatTime(durationMs)}</span>
  const slider = <input className={`range${compactDock ? ' android-dock-progress' : ''}`} type="range" aria-label="播放进度"
    aria-valuetext={compactDock ? `${formatTime(positionMs)} / ${formatTime(durationMs)}` : undefined}
    disabled={!track || durationMs <= 0} min={0} max={durationMs || 1} value={Math.min(positionMs, durationMs)}
    style={rangeStyle(positionMs, durationMs)} onChange={event => seek(Number(event.target.value))} />
  if (compactDock) return slider
  return <div className="progress">
    {!wideDock && elapsed}
    {slider}
    {wideDock ? <span className="dock-times">{elapsed}<span aria-hidden="true">/</span>{duration}</span> : duration}
  </div>
}

function Volume() {
  const player = usePlayback()
  const lastVolume = useRef(0.85)
  const Icon = player.volume ? Volume2 : VolumeX
  function mute() {
    if (player.volume === 0) player.setVolume(lastVolume.current)
    else { lastVolume.current = player.volume; player.setVolume(0) }
  }
  return <div className="volume">
    <IconButton label={player.volume ? '静音' : '取消静音'} onClick={mute}><Icon size={19} /></IconButton>
    <input type="range" className="range" aria-label="音量" min={0} max={1} step={0.01} value={player.volume} style={rangeStyle(player.volume, 1)} onChange={event => player.setVolume(Number(event.target.value))} />
  </div>
}

function Queue({ close, offline, onNavigate = close, className = '', motionRef, closing = false }: {
  close?: () => void; offline?: boolean; onNavigate?: () => void; className?: string; motionRef?: RefObject<HTMLElement | null>; closing?: boolean
}) {
  const player = usePlayback()
  const [confirm, setConfirm] = useState(false)
  const list = useRef<HTMLOListElement>(null)
  useEffect(() => {
    const scroll = list.current
    const row = scroll?.children[player.index]
    if (!scroll || !row) return
    const viewport = scroll.getBoundingClientRect()
    const bounds = row.getBoundingClientRect()
    scroll.scrollTop += Math.min(0, bounds.top - viewport.top) + Math.max(0, bounds.bottom - viewport.bottom)
  }, [player.index])
  return <section ref={motionRef} inert={closing} aria-hidden={closing || undefined} className={`queue-panel ${className}`} aria-label="播放队列">
    <header className="queue-header">
      <h2>播放队列 <small>{player.queue.length} 首</small></h2>
      <div className="inline-actions">
        <button type="button" className="text-button" disabled={player.index >= player.queue.length - 1} onClick={() => setConfirm(true)}>清空待播放</button>
        {close && <IconButton label="关闭队列" onClick={close}><X size={19} /></IconButton>}
      </div>
    </header>
    <ol className="queue-list" ref={list}>
      {player.queue.map((track, index) => {
        const current = index === player.index
        const pending = current && player.pending && Boolean(track.source)
        const bytes = track.localTrack?.size ?? track.size
        return <li key={trackKey(track)} className={current ? 'queue-current' : ''} onClick={isAndroid ? event => {
          if (event.target instanceof Element && !event.target.closest('button, a')) player.jump(index)
        } : undefined}>
          <div className="queue-song">
            <button type="button" className="queue-cover" aria-label={`播放 ${track.title}`} aria-current={current || undefined} onClick={() => player.jump(index)}>
              <Cover src={track.artUrl} pending={pending} draggable={false} />
              {current && !pending && <span className="queue-now"><PlayingBars /></span>}
            </button>
            <div className="queue-song-details">
              <button type="button" title={track.title} onClick={() => player.jump(index)}><strong>{track.title}</strong></button>
              <div className="queue-byline"><small><ArtistLinks track={track} offline={offline} onNavigate={onNavigate} /></small>
                <small><AlbumLink track={track} offline={offline} onNavigate={onNavigate} /></small></div>
            </div>
          </div>
          <div className="queue-actions">
            <span className="queue-track-duration" title="时长">{formatTime(track.durationMs)}</span>
            <span className="queue-track-size" title="大小">{bytes !== undefined && Number.isFinite(bytes) && bytes > 0 ? formatMegabytes(bytes) : '—'}</span>
            <IconButton label="移出队列" disabled={current} onClick={() => player.remove(index)}><X size={16} /></IconButton>
          </div>
        </li>
      })}
    </ol>
    {confirm && <Modal title="清空待播放" onClose={() => setConfirm(false)}><p className="modal-subtitle">移除当前曲目之后的所有歌曲？</p>
      <button className="secondary-button danger" onClick={() => { player.clearUpcoming(); setConfirm(false) }}>确认清空</button>
    </Modal>}
  </section>
}

function useCollectionTrack(track?: Track) {
  const { job } = useDownload(track)
  if (!track) return undefined
  const localId = track.source ? job?.trackId ?? (job ? undefined : track.localTrackId) : track.id
  return localId ? { ...track, id: localId, source: undefined } : undefined
}

function TaskbarControl({ track, offline }: { track?: Track; offline?: boolean }) {
  const local = useCollectionTrack(track)
  return <TaskbarPlayerToggle collectionTrack={offline ? undefined : local} />
}

export function PlaybackBar({ compact, compactProgress, onExpand, offline, showQueue, setShowQueue }: {
  compact: boolean; compactProgress?: boolean; onExpand: () => void; offline?: boolean; showQueue: boolean; setShowQueue: (open: boolean) => void
}) {
  const player = usePlayback()
  const collections = useCollections()
  const localTrack = useCollectionTrack(player.track)
  const showCollectionActions = !compact && !offline && Boolean(player.track)
  const summaryId = useId()
  const bar = useRef<HTMLElement>(null)
  const drawer = useQueueMotion(showQueue)
  const reopenTap = useRef<{ button: HTMLButtonElement; x: number; y: number; id: number; time: number } | undefined>(undefined)
  function rememberReopen(event: TouchEvent<HTMLElement>) {
    reopenTap.current = undefined
    if (!compact || event.touches.length !== 1 || !(event.target instanceof Element)) return
    const button = event.target.closest<HTMLButtonElement>('button')
    if (!button?.matches('.now-playing-button, .bar-compact button[aria-label="播放队列"]') || button.disabled) return
    if (!document.querySelector('.playing-page[inert]')) return
    const touch = event.touches[0]!
    reopenTap.current = { button, x: touch.clientX, y: touch.clientY, id: touch.identifier, time: performance.now() }
  }
  function checkReopen(event: TouchEvent<HTMLElement>, ended: boolean) {
    const start = reopenTap.current
    if (!start) return
    const touch = event.changedTouches[0]
    if (!touch || touch.identifier !== start.id || Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > 8 || performance.now() - start.time > 500) {
      reopenTap.current = undefined
      return
    }
    if (!ended) return
    reopenTap.current = undefined
    // Chromium may suppress the next synthesized click immediately after a
    // sheet drag. Complete this single tap through the original button handler.
    event.preventDefault()
    start.button.click()
  }
  function openPage(opener: HTMLButtonElement, direct = false) {
    if (bar.current) {
      bar.current.dataset.playerEntry = direct ? 'panel' : 'artwork'
      bar.current.querySelector('[data-player-opener]')?.removeAttribute('data-player-opener')
      opener.dataset.playerOpener = 'true'
    }
    onExpand()
  }
  useEffect(() => {
    if (!showQueue) return
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) setShowQueue(false) }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  }, [showQueue, setShowQueue])
  const cover = <Cover className="player-cover-anchor" src={player.track?.artUrl} pending={player.pending && Boolean(player.track?.source)} />
  const title = <strong title={player.track?.title}>{player.track?.title ?? '未在播放'}</strong>
  const summary = <span className="playing-summary" id={summaryId}>
    <span className="dock-title">
      {compact ? title : <button type="button" disabled={!player.track} onClick={event => openPage(event.currentTarget)}>{title}</button>}
      {player.track && <TrackQuality nas={player.track.nas} lossless={player.track.lossless} />}
    </span>
    {player.track && <small><ArtistLinks track={player.track} offline={offline || compact} /><span className="dock-album"><AlbumLink track={player.track} offline={offline || compact} /></span></small>}
  </span>
  return <>
    <section ref={bar} onTouchStartCapture={rememberReopen} onTouchMoveCapture={event => checkReopen(event, false)}
      onTouchEndCapture={event => checkReopen(event, true)} onTouchCancelCapture={() => { reopenTap.current = undefined }} className={`playback-bar${compact ? ' compact-playback-bar' : ''}${player.track ? ' has-track' : ''}`} aria-label="迷你播放器">
      {compactProgress && <Progress compactDock />}
      <div className="bar-identity">
        {compact
          ? <button type="button" className="now-playing-button" disabled={!player.track} aria-label="打开全屏播放器" aria-describedby={summaryId} onClick={event => openPage(event.currentTarget)}>
            {cover}{summary}
          </button>
          : <div className="now-playing-button">
            <button type="button" disabled={!player.track} aria-label="打开播放页" onClick={event => openPage(event.currentTarget)}>{cover}</button>
            {summary}
          </div>}
        {showCollectionActions && <div className="bar-favorites">{localTrack
          ? <>
            <FavoriteButton active={collections.favorite(localTrack)} onClick={() => collections.toggleFavorite(localTrack)} />
            <AddButton onClick={() => collections.choosePlaylist(localTrack)} />
          </>
          : <span className="online-actions-hint" title="下载至 NAS 后可收藏及添加歌单">在线试听</span>}
        </div>}
      </div>
      <div className="bar-transport"><Transport /><Progress wideDock={!compact} /></div>
      <div className="bar-compact"><TrackControls />
        {!isAndroid && <IconButton label="播放队列" aria-expanded={showQueue} onClick={event => { openPage(event.currentTarget, true); setShowQueue(true) }} disabled={!player.queue.length}><ListMusic size={20} /></IconButton>}
      </div>
      <div className="bar-extras">
        {desktop?.taskbar && <TaskbarControl track={player.track} offline={offline} />}
        <IconButton label="播放队列" aria-expanded={showQueue} onClick={() => setShowQueue(!showQueue)} disabled={!player.queue.length}><ListMusic size={21} /></IconButton>
        <Volume />
      </div>
    </section>
    {drawer.present && <aside ref={drawer.ref} className="queue-drawer" inert={!showQueue} aria-hidden={!showQueue || undefined}><Queue close={() => setShowQueue(false)} offline={offline} /></aside>}
  </>
}

function useLyricTimeline(lines: LyricLine[]) {
  const { positionMs } = usePlaybackProgress()
  const timed = lines.some(line => line.timed !== false)
  const items = useMemo(() => {
    if (!timed) return lines.map(line => ({ ...line, rows: [line] }))
    const grouped = new Map<number, LyricLine[]>()
    for (const line of lines) {
      if (line.timed === false) continue
      const previous = grouped.get(line.timeMs)
      if (previous) previous.push(line)
      else grouped.set(line.timeMs, [line])
    }
    return [...grouped].sort(([a], [b]) => a - b).map(([timeMs, rows]) => ({
      timeMs, text: rows.map(line => line.text).join('\n'), rows,
    }))
  }, [lines, timed])
  const next = items.findIndex(line => line.timeMs > positionMs)
  const active = (next === -1 ? items.length : next) - 1
  return { items, timed, active, positionMs }
}

function LyricPreview({ lines, loading, onOpen, buttonRef }: {
  lines: LyricLine[]; loading: boolean; onOpen: () => void; buttonRef: RefObject<HTMLButtonElement | null>
}) {
  const { items, timed, active } = useLyricTimeline(lines)
  const first = timed ? Math.max(0, Math.min(active, items.length - 2)) : 0
  const preview = items.slice(first, first + 2)
  const description = useId()
  return <button type="button" className="lyric-preview" ref={buttonRef} onClick={onOpen} aria-label="查看完整歌词" aria-describedby={description}>
    <span className="lyric-preview-lines" id={description}>
      {preview.map((line, i) => <span key={i} className={timed && first + i === active ? 'current' : undefined}>{line.text.split('\n')[0]}</span>)}
      {!preview.length && <span>{loading ? '正在载入歌词' : '暂无歌词'}</span>}
    </span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>
}

function Lyrics({ lines, wordHighlight }: { lines: LyricLine[]; wordHighlight: boolean }) {
  const { items, timed, active, positionMs } = useLyricTimeline(lines)
  const { seek } = usePlayback()
  const area = useRef<HTMLElement>(null)
  const activeLine = useRef<HTMLButtonElement>(null)
  const [manual, setManual] = useState(false)
  const touchStart = useRef<{ x: number; y: number } | undefined>(undefined)
  useEffect(() => {
    const scroll = area.current
    if (!scroll || !timed) return
    function center(smooth: boolean) {
      const line = activeLine.current
      if (!scroll || !line || manual) return
      scroll.scrollTo({
        top: line.offsetTop + (line.offsetHeight - scroll.clientHeight) / 2,
        behavior: smooth && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'instant',
      })
    }
    function updateHeight() {
      if (!scroll) return
      scroll.style.setProperty('--lyric-inset', `${Math.max(0, scroll.clientHeight / 2 - 20)}px`)
      center(false)
    }
    updateHeight()
    const observer = new ResizeObserver(updateHeight)
    observer.observe(scroll)
    return () => observer.disconnect()
  }, [manual, timed])
  useEffect(() => {
    const scroll = area.current
    const line = activeLine.current
    if (!manual && line && scroll) scroll.scrollTo({
      top: line.offsetTop + (line.offsetHeight - scroll.clientHeight) / 2,
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
    })
  }, [active, manual])
  return <div className="lyrics-section">
    <section className={`lyric-lines${timed ? ' timed-lyrics' : ' plain-lyrics'}${manual ? ' lyric-manual' : ''}`} ref={area} aria-label="同步歌词"
      tabIndex={0} onWheel={() => setManual(true)} onTouchStart={event => {
        const touch = event.touches[0]
        touchStart.current = touch && { x: touch.clientX, y: touch.clientY }
      }} onTouchMove={event => {
        const start = touchStart.current, touch = event.touches[0]
        if (start && touch && Math.abs(touch.clientY - start.y) > Math.max(7, Math.abs(touch.clientX - start.x))) setManual(true)
      }}
      onKeyDown={event => { if (['PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) setManual(true) }}>
      {items.map((line, index) => timed
        ? <button key={line.timeMs} type="button" className={index === active ? 'lyric-current' : ''} aria-current={index === active ? 'true' : undefined} data-distance={active < 0 ? undefined : Math.min(3, Math.abs(index - active))} ref={index === active ? activeLine : undefined}
          onClick={() => { seek(line.timeMs); setManual(false) }}>{line.rows.flatMap((row, i) => {
          if (wordHighlight && index === active && row.words?.length) {
            return <span key={i}>{row.words.map((word, j) => <span key={j}
              className={word.timeMs > positionMs ? 'lyric-word-pending' : 'lyric-word-sung'}>{word.text}</span>)}</span>
          }
          return row.text.split('\n').map((part, j) => <span key={`${i}:${j}`}>{part}</span>)
        })}</button>
        : <p key={index}>{line.text}</p>)}
    </section>
    {manual && timed && <button className="secondary-button resume-lyrics" onClick={() => setManual(false)}>返回当前歌词</button>}
  </div>
}

function ArtworkBackground({ url }: { url?: string }) {
  const [color, setColor] = useState<string>()
  function sample(event: React.SyntheticEvent) {
    if (!(event.target instanceof HTMLImageElement)) return
    try {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 8
      const context = canvas.getContext('2d', { willReadFrequently: true })
      if (!context) return
      context.drawImage(event.target, 0, 0, 8, 8)
      const pixels = context.getImageData(0, 0, 8, 8).data
      const sums = [0, 0, 0]
      for (let offset = 0; offset < pixels.length; offset += 4) {
        for (let channel = 0; channel < 3; channel++) sums[channel] = sums[channel]! + pixels[offset + channel]!
      }
      setColor(`rgb(${sums.map(value => Math.round(value / 64)).join(' ')})`)
    } catch { /* Use the theme fallback if the image cannot be sampled. */ }
  }
  return <div className={`playing-art-background${color ? ' has-art' : ''}`} aria-hidden="true" style={{ backgroundColor: color }} onLoadCapture={sample}><Cover src={url} /></div>
}

type PlayingPageProps = {
  connectionStatus?: ReactNode
  showLyrics: boolean; setShowLyrics: (value: boolean) => void
  open: boolean; mobile: boolean; offline: boolean; onClose: () => void; showQueue: boolean; setShowQueue: (value: boolean) => void; notice: string
}

export function PlayingPage(props: PlayingPageProps) {
  // The shell clears its queue flag as soon as the player closes. Keep the
  // last visible layout for the exit so the cover cannot replace the queue mid-fade.
  const [lastOpenQueue, setLastOpenQueue] = useState<boolean | undefined>(props.open ? props.showQueue : undefined)
  useLayoutEffect(() => {
    if (props.open) setLastOpenQueue(props.showQueue)
  }, [props.open, props.showQueue])
  const release = useCallback(() => setLastOpenQueue(undefined), [])
  if (!props.open && lastOpenQueue === undefined) return null
  return <PlayerSurface {...props} showQueue={props.open ? props.showQueue : Boolean(lastOpenQueue)} release={release} />
}

function PlayerSurface({ open, mobile, offline, onClose, showQueue, setShowQueue, showLyrics, setShowLyrics, notice, connectionStatus, release }: PlayingPageProps & { release: () => void }) {
  const player = usePlayback()
  const collections = useCollections()
  const { job } = useDownload(player.track)
  const touchQueue = useQueueMotion(mobile && showQueue, true)
  const mobileQueue = mobile && touchQueue.present
  const swipe = useRef<{ id: number; x: number; y: number; engaged: boolean; element: HTMLElement }>(undefined)
  const gestureAnimation = useRef<Animation | undefined>(undefined)
  const suppressClick = useRef(false)
  const backgroundPress = useRef<{ target: Element; x: number; y: number } | undefined>(undefined)
  const returnFocus = useRef<HTMLElement | null>(null)

  const [editor, setEditor] = useState(false)
  const [full, setFull] = useState(false)
  const [result, setResult] = useState<{ path: string; lines: LyricLine[] }>()
  const panel = useRef<HTMLElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const previewButton = useRef<HTMLButtonElement>(null)
  const previousLyrics = useRef(showLyrics)
  useLayoutEffect(() => {
    if (open && mobile && previousLyrics.current !== showLyrics) {
      const target = showLyrics ? closeButton.current : previewButton.current
      target?.focus({ preventScroll: true })
    }
    previousLyrics.current = showLyrics
  }, [open, mobile, showLyrics])
  const track = player.track
  const song = track ? trackKey(track) : ''
  const finishFlight = usePlayerFlight(open, panel, release, song)
  useLayoutEffect(() => {
    if (!open) gestureAnimation.current?.cancel()
  }, [open])
  useTrackCrossfade(panel, song, open)
  const path = player.lyricsPath
  useEffect(() => {
    if (!open || !path || offline) return
    let active = true
    void api.lyrics(path).then(({ lines }) => { if (active) setResult({ path, lines }) })
      .catch(() => { if (active) setResult({ path, lines: [] }) })
    return () => { active = false }
  }, [open, offline, path])
  function closePage() {
    if (document.fullscreenElement === panel.current) void document.exitFullscreen().catch(() => {})
    onClose()
  }
  function beginSwipe(event: PointerEvent<HTMLElement>) {
    if (!mobile || mobileQueue || event.pointerType !== 'touch' || !event.isPrimary || !(event.target instanceof Element)) return
    if (event.target.closest('button, a, input') || !open || !panel.current) return
    suppressClick.current = false
    swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY, engaged: false, element: panel.current }
  }
  function moveSwipe(event: PointerEvent<HTMLElement>) {
    const start = swipe.current
    if (!start || start.id !== event.pointerId) return
    const dx = event.clientX - start.x, dy = event.clientY - start.y
    if (!start.engaged) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return
      if (dy <= 0 || Math.abs(dx) > dy * .65) { swipe.current = undefined; return }
      start.engaged = true
      suppressClick.current = true
      finishFlight()
      gestureAnimation.current?.cancel()
      if (!start.element.hasPointerCapture(event.pointerId)) {
        try { start.element.setPointerCapture(event.pointerId) } catch { /* The pointer may already have left the window. */ }
      }
    }
    if (!reducedPlayerMotion()) start.element.style.transform = `translateY(${Math.max(0, dy)}px)`
  }
  function finishSwipe(event: PointerEvent<HTMLElement>, cancelled = false) {
    const start = swipe.current
    if (!start || start.id !== event.pointerId) return
    swipe.current = undefined
    if (start.engaged) window.setTimeout(() => { suppressClick.current = false }, 0)
    if (start.element.hasPointerCapture(event.pointerId)) start.element.releasePointerCapture(event.pointerId)
    const dx = event.clientX - start.x, dy = event.clientY - start.y
    if (!cancelled && dy > 65 && Math.abs(dx) < dy * .65) {
      closePage()
      return
    }
    const previous = start.element.style.transform
    start.element.style.removeProperty('transform')
    if (previous) gestureAnimation.current = settleGesture(start.element, previous)
  }
  useLayoutEffect(() => {
    const motion = matchMedia('(prefers-reduced-motion: reduce)')
    const reset = () => {
      swipe.current?.element.style.removeProperty('transform')
      swipe.current = undefined
      gestureAnimation.current?.cancel()
    }
    motion.addEventListener('change', reset)
    window.addEventListener('resize', reset)
    return () => { reset(); motion.removeEventListener('change', reset); window.removeEventListener('resize', reset) }
  }, [])
  useLayoutEffect(() => {
    if (open) {
      returnFocus.current = document.querySelector<HTMLElement>('.playback-bar [data-player-opener]') ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null)
      const focus = panel.current?.querySelector<HTMLElement>('.touch-queue button[aria-label="关闭队列"]') ?? closeButton.current ?? panel.current
      focus?.focus({ preventScroll: true })
      return
    }
    // The background and its opener are interactive again after this commit.
    const current = document.activeElement
    if (returnFocus.current?.isConnected && (current === document.body || panel.current?.contains(current) || current?.closest('.navigation-back'))) {
      returnFocus.current.focus({ preventScroll: true })
    }
    returnFocus.current = null
  }, [open])
  useEffect(() => {
    function fullscreen() { setFull(document.fullscreenElement === panel.current) }
    const element = panel.current
    document.addEventListener('fullscreenchange', fullscreen)
    return () => {
      document.removeEventListener('fullscreenchange', fullscreen)
      if (document.fullscreenElement === element) void document.exitFullscreen().catch(() => {})
    }
  }, [])
  useEffect(() => {
    if (!open) return
    function escape(event: KeyboardEvent) {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return
      if (mobile && event.key === 'Tab' && panel.current) {
        const controls = [...panel.current.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), [tabindex="0"]')]
          .filter(item => !item.closest('[inert]') && item.getClientRects().length)
        const first = controls[0], last = controls.at(-1)
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
        if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
        return
      }
      if (event.key !== 'Escape' || document.fullscreenElement) return
      if (showQueue) setShowQueue(false)
      else if (mobile && showLyrics) setShowLyrics(false)
      else onClose()
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  }, [open, mobile, showQueue, setShowQueue, showLyrics, setShowLyrics, onClose])
  if (!track) return null
  const lines = !offline && result && result.path === path ? result.lines : []
  const loadingLyrics = Boolean(path && !offline && result?.path !== path)
  const split = !mobile || (showLyrics && !mobileQueue)
  const overview = mobile && !mobileQueue && !showLyrics
  const localId = track.source ? job?.trackId ?? track.localTrackId : track.id
  const localTrack = localId ? { ...track, id: localId, source: undefined } : undefined
  const collectionTrack = !mobile && track.source && job && !job.trackId ? undefined : localTrack
  const favorite = !offline && (collectionTrack
    ? <FavoriteButton active={collections.favorite(collectionTrack)} onClick={() => collections.toggleFavorite(collectionTrack)} />
    : !localTrack && <OnlineFavoriteButton track={track} />)
  const layout = mobileQueue ? 'playing-split touch-queue-open' : split ? 'playing-split' : 'playing-overview'
  const emptyLyrics = <p className="muted lyric-add">暂无歌词{!track.source && !offline && <button className="text-button" type="button" onClick={() => setEditor(true)}>搜索或导入歌词</button>}</p>
  return <section ref={panel} inert={!open} aria-hidden={!open || undefined} tabIndex={-1}
    className={`playing-page playing-lyrics ${mobile ? 'android-lyrics overtone-touch-player' : 'desktop-playing-page'}`}
    aria-label="正在播放" role={mobile ? 'dialog' : 'region'} aria-modal={mobile && open || undefined}
    onPointerMove={moveSwipe} onPointerUp={event => finishSwipe(event)} onPointerCancel={event => finishSwipe(event, true)} onLostPointerCapture={event => { if (event.target === swipe.current?.element) finishSwipe(event, true) }}
    onClickCapture={event => { if (suppressClick.current && event.detail > 0) { suppressClick.current = false; event.preventDefault(); event.stopPropagation() } }}>
    <div className="playing-stage"
      onPointerDown={mobile ? undefined : event => {
        const target = event.target
        backgroundPress.current = event.isPrimary && event.button === 0 && target instanceof Element &&
          target.matches('.playing-stage, .playing-body, .playing-identity, .playing-caption, .playing-details, .lyrics-section, .lyric-lines, .lyrics-placeholder')
          ? { target, x: event.clientX, y: event.clientY } : undefined
      }}
      onClick={mobile ? undefined : event => {
        const start = backgroundPress.current
        backgroundPress.current = undefined
        if (!open || !start || start.target !== event.target || event.defaultPrevented ||
          Math.hypot(event.clientX - start.x, event.clientY - start.y) > 6 || window.getSelection()?.isCollapsed === false) return
        if (showQueue) setShowQueue(false)
        else closePage()
      }}>
      <ArtworkBackground key={track.artUrl ?? trackKey(track)} url={track.artUrl} />
      {mobile && <header className="playing-header" onPointerDown={beginSwipe}>
        <button ref={closeButton} type="button" className="icon-button playing-close" aria-label={showLyrics && !mobileQueue ? '返回封面' : '收起播放器'} onClick={showLyrics && !mobileQueue ? () => setShowLyrics(false) : closePage}><ChevronDown size={23} /></button>
        <div className="inline-actions playing-header-actions">
          {connectionStatus}
          {!isAndroid && document.fullscreenEnabled && <IconButton label={full ? '退出浏览器全屏' : '进入浏览器全屏'} onClick={() => {
            if (full) void document.exitFullscreen().catch(() => {})
            else void panel.current?.requestFullscreen().catch(() => {})
          }}><Maximize size={18} /></IconButton>}
        </div>
      </header>}
      <div className={`playing-measure playing-body ${layout}`}>
        <div className="playing-identity">
          <Cover key={track.artUrl ?? trackKey(track)} src={track.artUrl} className="full-cover"
            pending={player.pending && Boolean(track.source)}
            fallback={<span className="playing-cover-fallback"><span className="playing-record" /><span>{track.title}</span></span>} />
          {overview && <LyricPreview lines={lines} loading={loadingLyrics} buttonRef={previewButton} onOpen={() => setShowLyrics(true)} />}
          <div className="playing-caption">
            <div className="playing-details">
              <div className="playing-song">
                <PlayingTitle key={song} track={track} playing={player.playing} />
                <p key={song + '-byline'} className="playing-byline">
                  <ArtistLinks track={track} offline={offline} playerPage />
                  <span className="playing-album"><AlbumLink track={track} offline={offline} playerPage /></span>
                </p>
              </div>
              {!offline && <div className="inline-actions playing-song-actions">
                {favorite}
                {!mobile && <>
                  {collectionTrack ? <AddButton onClick={() => collections.choosePlaylist(collectionTrack)} />
                    : <span className="online-actions-hint" title="下载至 NAS 后可收藏及添加歌单">在线试听</span>}
                  {track.source && <DownloadButton track={track} />}
                </>}
              </div>}
            </div>
          </div>
        </div>
        {mobileQueue && <Queue motionRef={touchQueue.ref} closing={!showQueue} className="touch-queue" offline={offline} close={() => setShowQueue(false)}
          onNavigate={() => setShowQueue(false)} />}
        {split && lines.length > 0 && <Lyrics key={path} lines={lines} wordHighlight={!mobile} />}
        {split && !lines.length && <div className="lyrics-placeholder">{loadingLyrics ? <p className="muted">正在载入歌词</p> : emptyLyrics}</div>}
      </div>
      {mobile && <footer className="playing-measure player-controls">
        <Progress />
        <div className="player-control-row">
          <Transport large queueButton={<IconButton label="播放队列" onClick={() => setShowQueue(!showQueue)} aria-expanded={showQueue}><ListMusic size={22} /></IconButton>} />
        </div>
      </footer>}
    </div>
    {editor && <LyricEditor track={track} close={() => setEditor(false)} />}
    {open && notice && <ErrorToast message={notice} />}
  </section>
}
