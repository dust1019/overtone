import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type HTMLAttributes, type ReactNode } from 'react'
import { AlertCircle, Check, Heart, LoaderCircle, Music2, Play, Plus, UserRound, X } from 'lucide-react'
import { DeviceCacheBadge } from './device-cache'
import { AlbumLink, ArtistLinks } from './metadata-links'
import { formatMegabytes, formatTime, type Track } from './model'
import { usePlayback } from './player'
import { isAndroid, native } from './platform'
import { surfaceMotion, useToastMotion } from './shared-motion'
import './song-row.css'

const nativeArtwork = new Map<string, Promise<string>>()

function artworkUrl(path?: string) {
  if (path?.startsWith('/') && !path.startsWith('//')) return path
  if (path?.startsWith('https://')) return path
  return undefined
}

export function Cover({ src, className = '', fallback, pending, draggable }: { src?: string; className?: string; fallback?: ReactNode; pending?: boolean; draggable?: boolean }) {
  const element = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(!isAndroid)
  const [loaded, setLoaded] = useState<string>()
  const [resolved, setResolved] = useState<{ src: string; url: string }>()
  const [broken, setBroken] = useState<string>()
  const path = artworkUrl(src)
  useEffect(() => {
    if (visible || !element.current) return
    const observer = new IntersectionObserver(([entry]) => {
      if (entry?.isIntersecting) { setVisible(true); observer.disconnect() }
    }, { rootMargin: '160px' })
    observer.observe(element.current)
    return () => observer.disconnect()
  }, [visible])
  useEffect(() => {
    if (!visible || !isAndroid || !path?.startsWith('/')) return
    let active = true
    let work = nativeArtwork.get(path)
    if (!work) {
      work = native.readAsset({ path }).then(({ mime, base64 }) => {
        if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif'].includes(mime)) return ''
        return `data:${mime};base64,${base64}`
      })
      if (nativeArtwork.size >= 32) nativeArtwork.delete(nativeArtwork.keys().next().value!)
      nativeArtwork.set(path, work)
    }
    void work.then((url) => {
      if (active) setResolved({ src: path, url })
    }).catch(() => nativeArtwork.delete(path))
    return () => { active = false }
  }, [path, visible])
  const url = isAndroid && path?.startsWith('/') ? (resolved?.src === path ? resolved.url : undefined) : path
  return (
    <span className={`cover ${className}`} ref={element} aria-hidden={!pending || undefined}>
      {fallback ?? (className.includes('artist-avatar') ? <UserRound className="cover-placeholder" strokeWidth={1.3} /> : <Music2 className="cover-placeholder" strokeWidth={1.4} />)}
      {url && url !== broken && <img src={url} alt="" loading="lazy" referrerPolicy="no-referrer" draggable={draggable} style={{ opacity: loaded === url ? 1 : 0 }}
        onLoad={() => setLoaded(url)} onError={() => setBroken(url)} />}
      {pending && <span className="cover-loading" role="status" aria-label="加载中">
        <LoaderCircle className="spin" aria-hidden="true" />
      </span>}
    </span>
  )
}

export function IconButton({
  label, children, className = '', ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; children: ReactNode }) {
  return (
    <button type="button" className={`icon-button ${className}`} aria-label={label} title={label} {...props}>
      {children}
    </button>
  )
}

export function FavoriteButton({ active, onClick }: { active: boolean; onClick: () => void }) {
  return (
    <IconButton label={active ? '取消收藏' : '收藏'} aria-pressed={active} className={active ? 'marked' : ''} onClick={onClick}>
      <Heart size={21} fill={active ? 'currentColor' : 'none'} strokeWidth={1.65} />
    </IconButton>
  )
}

export function AddButton({ onClick }: { onClick: () => void }) {
  return <IconButton label="添加至歌单" onClick={onClick}><Plus size={23} strokeWidth={1.55} /></IconButton>
}

export function TrackQuality({ nas, lossless, size }: Pick<Track, 'nas' | 'lossless' | 'size'>) {
  const fileSize = size !== undefined && Number.isFinite(size) && size > 0 ? formatMegabytes(size) : undefined
  if (!(nas || lossless || fileSize)) return null
  return <span className="track-quality">
    {nas && <span className="track-badge nas-badge" title="已收录于 NAS">NAS</span>}
    {lossless && <span className="track-badge lossless-badge" title="无损音频">无损</span>}
    {fileSize && <span className="track-file-size">{fileSize}</span>}
  </span>
}

const independentControl = 'button:not([data-row-play]), a, input, select, textarea, [data-row-action]'

export function useContextGesture(open?: (target: HTMLElement) => void): HTMLAttributes<HTMLElement> {
  const press = useRef<{ pointer: number; x: number; y: number; timer: ReturnType<typeof setTimeout> } | undefined>(undefined)
  const held = useRef(false)

  function cancel() {
    if (press.current) clearTimeout(press.current.timer)
    press.current = undefined
  }
  useEffect(() => cancel, [])
  if (!open) return {}
  function trigger(target: EventTarget, row: HTMLElement) {
    if (!(target instanceof Element) || !row.contains(target) || target.closest(independentControl)) return
    return target.closest<HTMLElement>('[data-row-play]') ?? row.querySelector<HTMLElement>('.track-title') ?? row
  }
  return {
    'aria-keyshortcuts': 'Shift+F10',
    onPointerDown(event) {
      cancel()
      if (!event.isPrimary) return
      held.current = false
      if (event.pointerType !== 'touch' || event.button !== 0) return
      const target = trigger(event.target, event.currentTarget)
      if (!target) return
      press.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, timer: setTimeout(() => {
        press.current = undefined
        held.current = true
        open(target)
      }, 500) }
    },
    onPointerMove(event) {
      const current = press.current
      if (current?.pointer === event.pointerId && Math.hypot(event.clientX - current.x, event.clientY - current.y) > 10) cancel()
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onPointerLeave: cancel,
    onContextMenu(event) {
      const target = trigger(event.target, event.currentTarget)
      if (!target) return
      event.preventDefault()
      if (event.button !== 2 || held.current) return
      cancel()
      held.current = true
      open(target)
    },
    onKeyDown(event) {
      if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
      const target = trigger(event.target, event.currentTarget)
      if (!target) return
      event.preventDefault()
      open(target)
    },
    onClickCapture(event) {
      if (!held.current || !event.detail || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return
      held.current = false
      event.preventDefault()
      event.stopPropagation()
    },
  }
}

export function PlayingBars() {
  const { playing, pending } = usePlayback()
  return <span className="playing-bars" data-playing={playing && !pending} aria-hidden="true"><i /><i /><i /></span>
}

export function TrackRow({
  track,
  current,
  onPlay,
  leadingAction,
  actions,
  downloadAction,
  offline,
  numbered,
  onlineBadge,
  deviceTrackId,
  onlineSource,
  catalogPosition,
  pending,
  playlistPosition,
  selection,
  rowContext,
  songMenu,
}: {
  track: Track
  current?: boolean
  onPlay: () => void
  leadingAction?: ReactNode
  actions?: ReactNode
  downloadAction?: ReactNode
  offline?: boolean
  numbered?: boolean
  onlineBadge?: boolean
  deviceTrackId?: string
  onlineSource?: string
  catalogPosition?: number
  pending?: boolean
  playlistPosition?: number
  selection?: ReactNode
  rowContext?: (target: HTMLElement) => void
  songMenu?: ReactNode
}) {
  const songRow = useContextGesture(rowContext)
  const loadingCover = Boolean(current && pending)
  const indicator = current && !loadingCover ? <PlayingBars /> : null
  const playlist = playlistPosition !== undefined
  const albumPosition = track.trackNumber ? `${track.discNumber && track.discNumber > 1 ? track.discNumber + '.' : ''}${track.trackNumber}` : undefined
  const position = numbered ? albumPosition ?? catalogPosition : catalogPosition
  const duration = <span className="track-duration">{formatTime(track.durationMs)}</span>
  const sizeBytes = track.localTrack?.size ?? track.size
  const size = typeof sizeBytes === 'number' && Number.isFinite(sizeBytes) && sizeBytes > 0 ? formatMegabytes(sizeBytes) : undefined
  return (
    <li className={`track-row${playlist ? ' playlist-track' : ''}${current ? ' current' : ''}`} aria-current={current || undefined} {...songRow} onClick={event => {
      if ((isAndroid || (rowContext && window.matchMedia('(pointer: coarse)').matches)) && !event.defaultPrevented &&
          event.target instanceof Element && event.currentTarget.contains(event.target) &&
          !event.target.closest('button, a, input, select, textarea, [data-row-action]')) onPlay()
    }}>
      {playlist && <span className="playlist-track-position" data-row-action={selection ? '' : undefined}>{selection ?? indicator ?? playlistPosition}</span>}
      <div className="track-main">
        {leadingAction && <span className="track-leading-action">{leadingAction}</span>}
        {position !== undefined && <span className="track-number">{indicator ?? position}</span>}
        <button type="button" data-row-play className="track-cover" aria-label={`播放 ${track.title}`} onClick={onPlay}>
          <Cover src={track.artUrl} pending={loadingCover} />
          {!current && <span className="cover-play"><Play size={22} fill="currentColor" strokeWidth={0} /></span>}
        </button>
        <span className="track-info">
          <span className="track-title-line">
            {indicator}
            <button type="button" data-row-play className="track-title" title={track.title} onClick={onPlay}>{track.title}</button>
            <TrackQuality nas={track.nas} lossless={track.lossless} />
            {onlineBadge && <span className="track-badge muted" title="通过网络音源播放">网络</span>}
            <DeviceCacheBadge track={track} localId={deviceTrackId} />
          </span>
          <span className="track-byline">
            <span className="track-artist"><ArtistLinks track={track} offline={offline} onlineSource={onlineSource} /></span>
            {!playlist && track.album && <span className="track-album-inline"><AlbumLink track={track} offline={offline} onlineSource={onlineSource} /></span>}
          </span>
        </span>
      </div>
      <span className="track-album" title={track.album}>{playlist && !track.album ? '—' : <AlbumLink track={track} offline={offline} onlineSource={onlineSource} />}</span>
      <span className="track-actions">
        {actions}
        <span className="track-row-end">
          {duration}<span className="track-row-size" title={size === undefined ? undefined : `文件大小 ${size}`}>{size}</span>
        </span>
        {songMenu}
        {downloadAction}
      </span>
    </li>
  )
}

export function Loading({ label = '载入中' }: { label?: string }) {
  return <div className="loading" role="status"><span className="loading-skeleton" aria-hidden="true" /><span>{label}</span></div>
}

export function Empty({ title, icon, children }: { title: string; icon?: ReactNode; children?: ReactNode }) {
  return <div className="empty-state">{icon ?? <Music2 size={26} strokeWidth={1.5} />}<strong>{title}</strong>{children}</div>
}

export function ErrorState({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="error-state" role="alert">
      <AlertCircle size={18} />
      <span>{message}</span>
      {retry && <button type="button" className="text-button" onClick={retry}>重试</button>}
    </div>
  )
}

export function Modal({ title, children, onClose, className = '', hideClose = false }: { title: string; children: ReactNode; onClose: () => void; className?: string; hideClose?: boolean }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const pressStart = useRef<EventTarget | null>(null)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    const leave = surfaceMotion(element, 'panel')
    return () => { leave(); element.close() }
  }, [])
  return (
    <dialog
      ref={dialog}
      className={`modal ${className}`}
      aria-label={title}
      onCancel={event => {
        if (event.target !== event.currentTarget) return
        event.preventDefault()
        event.stopPropagation()
        onClose()
      }}
      onPointerDownCapture={event => { pressStart.current = event.target }}
      onPointerCancel={() => { pressStart.current = null }}
      onClickCapture={event => {
        if (event.target instanceof Element && event.target.closest('dialog') !== event.currentTarget) return
        const start = pressStart.current
        pressStart.current = null
        if (event.detail > 0 && !start) {
          // A long press can open this dialog before the originating finger lifts.
          event.preventDefault()
          event.stopPropagation()
        } else if (start === event.currentTarget && event.target === event.currentTarget) onClose()
      }}
    >
      <div className="modal-inner">
        <div className="modal-header"><h2>{title}</h2>{!hideClose && <IconButton label="关闭" onClick={onClose}><X size={21} /></IconButton>}</div>
        {children}
      </div>
    </dialog>
  )
}

export function Toast({ children, className = '', role }: { children: ReactNode; className?: string; role?: 'alert' | 'status' }) {
  const ref = useRef<HTMLDivElement>(null)
  useToastMotion(ref)
  return <div ref={ref} className={`toast ${className}`} role={role}>{children}</div>
}

export function SuccessToast({ message }: { message: string }) {
  return <Toast role="status"><Check size={17} aria-hidden="true" />{message}</Toast>
}

export function ErrorToast({ message }: { message: string }) {
  return <Toast className="toast-error" role="alert"><AlertCircle size={17} aria-hidden="true" />{message}</Toast>
}
