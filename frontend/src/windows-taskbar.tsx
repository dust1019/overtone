import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AppWindow, Heart, Maximize2, Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import { useCollections } from './collections'
import { trackKey, type Track } from './model'
import { usePlayback } from './player'
import { Cover, IconButton } from './ui'
import { desktop, miniPlayer, type TaskbarAction, type TaskbarDrag, type TaskbarState } from './windows'
import './windows-taskbar.css'

export function TaskbarPlayerToggle({ collectionTrack }: { collectionTrack?: Track }) {
  const bridge = desktop!.taskbar!
  const player = usePlayback()
  const collections = useCollections()
  const [visible, setVisible] = useState(false)
  const [placed, setPlaced] = useState(false)
  const [busy, setBusy] = useState(false)
  const run = useRef<(action: TaskbarAction, key: string) => void>(() => {})
  const { track, playing, pending } = player
  const key = track ? trackKey(track) : ''
  const canFavorite = Boolean(collectionTrack)
  const favorite = collectionTrack ? collections.favorite(collectionTrack) : false

  useLayoutEffect(() => {
    run.current = (action, expectedKey) => {
      if (!key || expectedKey !== key) return
      if (action === 'previous') player.previous()
      else if (action === 'next') player.next()
      else if (action === 'toggle' && (!pending || track?.source)) player.toggle()
      else if (action === 'favorite' && collectionTrack) collections.toggleFavorite(collectionTrack)
    }
  })
  useLayoutEffect(() => {
    let active = true, received = false, placementReceived = false
    const unbindVisibility = bridge.onVisibility(value => { received = true; setVisible(value) })
    const unbindPlacement = bridge.onPlacement(value => { placementReceived = true; setPlaced(value) })
    const unbindCommand = bridge.onCommand((action, expectedKey) => run.current(action, expectedKey))
    void bridge.getVisible().then(value => { if (active && !received) setVisible(value) }).catch(() => {})
    void bridge.getPlacement().then(value => { if (active && !placementReceived) setPlaced(value) }).catch(() => {})
    return () => {
      active = false
      unbindVisibility()
      unbindPlacement()
      unbindCommand()
      void bridge.publish(null).catch(() => {})
    }
  }, [bridge])
  useLayoutEffect(() => {
    void bridge.publish(key && track ? { key, title: track.title, artist: track.artist ?? '', artUrl: track.artUrl ?? '',
      playing, pending, online: Boolean(track.source), favorite, canFavorite,
      mediaSource: track.offline ? 'local' : track.source ? 'network' : track.nas ? 'nas' : '',
      lossless: !track.source && track.lossless === true } : null).catch(() => {})
  }, [bridge, key, track?.title, track?.artist, track?.artUrl, track?.source, track?.offline, track?.nas, track?.lossless,
    playing, pending, favorite, canFavorite])

  async function toggle() {
    setBusy(true)
    try { await bridge.setVisible(!visible) }
    catch { collections.notify('无法打开任务栏迷你播放器', 'error') }
    finally { setBusy(false) }
  }

  return <IconButton label="任务栏迷你播放器" title={visible ? (placed ? '隐藏已停靠的迷你播放器' : '隐藏桌面上的迷你播放器') : '显示任务栏迷你播放器'}
    aria-pressed={visible} className="taskbar-player-toggle" disabled={busy} onClick={() => void toggle()}>
    <AppWindow size={18} aria-hidden="true" />
  </IconButton>
}

export function TaskbarMiniPlayer() {
  const bridge = miniPlayer!
  const [track, setTrack] = useState<TaskbarState | null>(null)
  const pointer = useRef<number | null>(null)
  useEffect(() => {
    let active = true, received = false
    const unbind = bridge.onState(value => { received = true; setTrack(value) })
    void bridge.getState().then(value => { if (active && !received) setTrack(value) }).catch(() => {})
    return () => { active = false; unbind() }
  }, [bridge])
  function command(action: TaskbarAction | 'restore') { void bridge.command(action, track?.key).catch(() => {}) }
  function drag(phase: TaskbarDrag) { void bridge.drag(phase).catch(() => {}) }
  function finishDrag(id: number, phase: 'end' | 'cancel') {
    if (pointer.current !== id) return
    pointer.current = null
    drag(phase)
  }
  const waiting = Boolean(track?.pending && track.online)
  const PlayingIcon = track?.playing || waiting ? Pause : Play
  const title = track?.title || '未在播放'
  const artist = track?.artist || (track ? '未知艺人' : 'overtone')
  const source = track?.mediaSource
  const sourceLabel = source ? { nas: 'NAS', network: '网络', local: '本地' }[source] : ''
  return <section className="taskbar-mini" aria-label="任务栏迷你播放器"
    onDragStart={event => event.preventDefault()}
    onKeyDown={event => {
      if (event.key !== 'Escape') return
      if (pointer.current !== null) finishDrag(pointer.current, 'cancel')
    }}>
    <IconButton label="移动迷你播放器" className="taskbar-mini-grip"
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || pointer.current !== null) return
        event.currentTarget.setPointerCapture(event.pointerId)
        pointer.current = event.pointerId
        drag('start')
      }}
      onPointerMove={event => { if (pointer.current === event.pointerId) drag('move') }}
      onPointerUp={event => finishDrag(event.pointerId, 'end')}
      onPointerCancel={event => finishDrag(event.pointerId, 'cancel')}
      onLostPointerCapture={event => finishDrag(event.pointerId, 'cancel')}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        drag(event.key === 'ArrowLeft' ? 'left' : 'right')
      }}>
      <span aria-hidden="true" />
    </IconButton>
    <IconButton label="收藏" title={track?.favorite ? '取消收藏' : '收藏'} disabled={!track?.canFavorite} aria-pressed={Boolean(track?.favorite)}
      className="taskbar-mini-favorite" onClick={() => command('favorite')}><Heart size={19} fill={track?.favorite ? 'currentColor' : 'none'} aria-hidden="true" /></IconButton>
    <IconButton label="打开 overtone 主窗口" className="taskbar-mini-open" onClick={() => command('restore')}>
      <Cover className="taskbar-mini-cover" src={track?.artUrl} pending={waiting} draggable={false} />
      <span className="taskbar-mini-expand" aria-hidden="true"><Maximize2 size={15} /></span>
    </IconButton>
    <div className="taskbar-mini-info" aria-live="polite">
      <div className="taskbar-mini-title">
        <strong title={title}>{title}</strong>
        {sourceLabel && <span className={`taskbar-mini-badge taskbar-mini-${source}`}>{sourceLabel}</span>}
        {track?.lossless && <span className="taskbar-mini-badge taskbar-mini-lossless">无损</span>}
      </div>
      <small title={artist}>{artist}</small>
    </div>
    <IconButton label="上一首" disabled={!track} onClick={() => command('previous')}><SkipBack size={16} fill="currentColor" aria-hidden="true" /></IconButton>
    <IconButton label={waiting ? '取消加载' : track?.playing ? '暂停' : '播放'} className="taskbar-mini-play" disabled={!track || (track.pending && !waiting)}
      onClick={() => command('toggle')}><PlayingIcon size={19} fill="currentColor" aria-hidden="true" /></IconButton>
    <IconButton label="下一首" disabled={!track} onClick={() => command('next')}><SkipForward size={16} fill="currentColor" aria-hidden="true" /></IconButton>
  </section>
}
