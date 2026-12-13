import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Heart, LoaderCircle, Play, UserRound } from 'lucide-react'
import { catalogNumber } from './catalog-display'
import { DetailArtwork } from './detail-artwork'
import { useCollections } from './collections'
import { DeviceCacheBadge } from './device-cache'
import { OnlineFavoriteButton } from './downloads'
import { AlbumLink, ArtistLinks, trackAlbum } from './metadata-links'
import { formatMegabytes, formatTime, trackKey, type Track } from './model'
import { isAndroid } from './platform'
import { usePlayback } from './player'
import { CollectionMenu, localSong, SongActionItems } from './song-actions'
import { TrackEditor } from './track-tools'
import { Cover, FavoriteButton, Modal, PlayingBars, TrackQuality, useContextGesture } from './ui'
export { CollectionMenu } from './song-actions'

export function CollectionHero({ title, artUrl, subtitle, kind = 'playlist', count, onPlay, playDisabled, children }: {
  title: string
  artUrl?: string
  subtitle?: ReactNode
  kind?: 'favorites' | 'playlist' | 'album' | 'artist'
  count: number
  onPlay: () => void
  playDisabled?: boolean
  children?: ReactNode
}) {
  const fallback = kind === 'artist' ? <UserRound className="cover-placeholder" strokeWidth={1.3} />
    : kind === 'favorites' ? <Heart className="cover-placeholder" strokeWidth={1.35} /> : undefined

  return <header className={'collection-hero collection-hero--' + kind}>
    <DetailArtwork src={artUrl} />
    <Cover src={artUrl} className="collection-hero-cover" fallback={fallback} draggable={false} />
    <div className="collection-hero-info">
      <h1>{title}</h1>
      {subtitle && <div className="collection-hero-subtitle">{subtitle}</div>}
      <div className="collection-hero-actions">
        <button type="button" className="primary-button collection-hero-play" disabled={playDisabled || count === 0} onClick={onPlay}>
          <Play size={14} fill="currentColor" strokeWidth={1.4} aria-hidden="true" />播放全部 {count}
        </button>
        {children}
      </div>
    </div>
  </header>
}

type CollectionTrackAction = (track: Track, trigger: HTMLButtonElement) => void
type TrackWindow = { step: number; onOffset: (offset: number) => void; feedback: ReactNode }

function useTrackWindow(total: number, { step, onOffset }: Partial<TrackWindow> = {}) {
  const list = useRef<HTMLOListElement>(null)
  useLayoutEffect(() => {
    const element = list.current
    const viewport = element?.closest('.content-wrap')
    if (!element || !viewport || !step || !onOffset || !total) return

    // The three batches cover the viewport and leave one batch of headroom in either direction.
    const update = () => {
      const bounds = element.getBoundingClientRect()
      if (!bounds.height) return
      const rowHeight = bounds.height / total
      const scrolled = viewport.getBoundingClientRect().top - bounds.top
      const batch = Math.floor(scrolled / rowHeight / step)
      const lastWindow = Math.ceil(total / step) - 3
      onOffset(Math.max(0, Math.min(batch - 1, lastWindow)) * step)
    }
    const observer = new ResizeObserver(update)
    observer.observe(element)
    observer.observe(viewport)
    viewport.addEventListener('scroll', update)
    return () => {
      observer.disconnect()
      viewport.removeEventListener('scroll', update)
    }
  }, [step, onOffset, total])
  return list
}

export function CollectionTracks({
  items, playbackItems = items, hideAlbum = false, numberOffset = 0, descendingTotal,
  total = descendingTotal ?? numberOffset + items.length, virtual, onRemove,
}: {
  items: Track[]
  playbackItems?: Track[]
  hideAlbum?: boolean
  numberOffset?: number
  descendingTotal?: number
  total?: number
  virtual?: TrackWindow
  onRemove?: CollectionTrackAction
}) {
  const playback = usePlayback()
  const activeKey = playback.track && trackKey(playback.track)
  const variant = hideAlbum ? ' collection-tracks--no-album' : ''
  const platformVariant = isAndroid ? ' collection-tracks--android' : ''
  const list = useTrackWindow(total, virtual)

  function play(track: Track) {
    const index = playbackItems.findIndex(item => trackKey(item) === trackKey(track))
    if (index >= 0) void playback.playTrack(playbackItems, index)
  }

  const digits = String(total).length
  const indexWidth = { '--collection-index-digits': Math.max(2, Math.min(6, digits)) } as CSSProperties
  const spacers = virtual ? {
    paddingBlockStart: `calc(${numberOffset} * var(--collection-track-height))`,
    paddingBlockEnd: `calc(${Math.max(0, total - numberOffset - items.length)} * var(--collection-track-height))`,
  } : undefined
  return <div className={'collection-tracks' + variant + platformVariant} style={indexWidth}>
    {virtual?.feedback && <div className="collection-window-feedback">{virtual.feedback}</div>}
    <div className="collection-track-header" aria-hidden="true">
      <span /><span>#</span>
      <span>歌曲</span>
      <span className="collection-track-artist">歌手</span>
      {!hideAlbum && <span className="collection-track-album">专辑</span>}
      <span className="collection-track-duration">时长</span>
      <span className="collection-track-size">大小</span>
      {!isAndroid && <span />}
    </div>
    <ol className={virtual ? 'collection-track-list is-windowed' : 'collection-track-list'}
      aria-label="歌曲列表" role="list" ref={list} style={spacers}>
      {items.map((track, index) => <CollectionTrack key={trackKey(track) + ':' + (numberOffset + index)} track={track}
        listSize={virtual && total} listPosition={virtual && numberOffset + index + 1}
        current={trackKey(track) === activeKey} pending={playback.pending} position={catalogNumber(numberOffset + index, descendingTotal)}
        hideAlbum={hideAlbum} onPlay={() => play(track)} onRemove={onRemove} />)}
    </ol>
  </div>
}

function CollectionTrack({ track, current, pending, position, listSize, listPosition, hideAlbum, onPlay, onRemove }: {
  track: Track
  current: boolean
  pending: boolean
  position: number
  listSize?: number
  listPosition?: number
  hideAlbum: boolean
  onPlay: () => void
  onRemove?: CollectionTrackAction
}) {
  const collection = useCollections()
  const [dialog, setDialog] = useState<{ kind: 'actions' | 'edit'; trigger: HTMLButtonElement }>()
  const menuTrigger = useRef<HTMLSpanElement>(null)
  const local = localSong(track)
  const shown = track.localTrack ?? track
  const album = trackAlbum(shown)
  const rowGesture = useContextGesture(target => {
    if (!isAndroid) {
      menuTrigger.current?.querySelector<HTMLButtonElement>('.collection-menu-trigger')?.click()
      return
    }
    const trigger = target instanceof HTMLButtonElement ? target : target.querySelector<HTMLButtonElement>('[data-row-play]')
    if (trigger) setDialog({ kind: 'actions', trigger })
  })

  function close(restoreFocus = true) {
    const trigger = dialog?.trigger
    setDialog(undefined)
    if (restoreFocus && trigger) requestAnimationFrame(() => {
      if (trigger.isConnected) trigger.focus({ preventScroll: true })
    })
  }

  function edit(trigger: HTMLButtonElement) {
    if (!local) return
    setDialog({ kind: 'edit', trigger })
  }

  function actions(closeActions: (restoreFocus?: boolean) => void, trigger: HTMLButtonElement, menu: boolean) {
    return <SongActionItems track={track} close={closeActions} trigger={trigger} menu={menu}
      onEdit={local ? () => edit(trigger) : undefined} onRemove={onRemove ? () => onRemove(track, trigger) : undefined} />
  }

  const size = typeof shown.size === 'number' && Number.isFinite(shown.size) && shown.size > 0
    ? formatMegabytes(shown.size) : undefined
  const duration = shown.durationMs === undefined ? formatTime(track.durationMs) : formatTime(shown.durationMs)

  return <li className="collection-track" value={position} aria-setsize={listSize} aria-posinset={listPosition}
    aria-current={current || undefined} {...rowGesture} onClick={event => {
    if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target) || event.defaultPrevented ||
      event.target.closest('button, a, input, [role="menu"]')) return
    onPlay()
  }}>
    <span className="collection-track-favorite">
      {local ? <FavoriteButton active={collection.favorite(local)} onClick={() => collection.toggleFavorite(local)} />
        : <OnlineFavoriteButton track={track} />}
    </span>
    <span className="collection-track-number" aria-hidden="true">
      {current
        ? pending ? <LoaderCircle size={13} className="spin" /> : <PlayingBars />
        : <><span>{position}</span><Play size={13} fill="currentColor" strokeWidth={1.4} /></>}
    </span>
    <div className="collection-track-main">
      <div className="collection-track-primary">
        <button type="button" data-row-play aria-label={'播放 ' + track.title} title={track.title} className="collection-track-title" onClick={() => onPlay()}>
          {track.title}
        </button>
        <span className="collection-track-quality">
          <TrackQuality nas={shown.nas} lossless={shown.lossless} />
          <DeviceCacheBadge track={track} />
        </span>
      </div>
      <div className="collection-track-byline">
        <ArtistLinks track={track} />
        {!hideAlbum && album && <> · <AlbumLink track={track} /></>}
      </div>
    </div>
    <span className="collection-track-artist"><ArtistLinks track={track} /></span>
    {!hideAlbum && <span className="collection-track-album" title={album?.name}>{album ? <AlbumLink track={track} /> : '—'}</span>}
    <span className="collection-track-duration">{duration.includes('–') ? duration : duration.padStart(5, '0')}</span>
    <span className="collection-track-size" title={size}>{size ?? '—'}</span>
    {!isAndroid && <span ref={menuTrigger}>
      <CollectionMenu label={track.title + ' 更多操作'}>{(dismiss, trigger) => actions(dismiss, trigger, true)}</CollectionMenu>
    </span>}
    {dialog && createPortal(
      dialog.kind === 'edit' && local ? <TrackEditor track={local} close={close} />
        : <Modal title={track.title} className="centered-modal song-action-dialog" onClose={close}>
          {actions(() => close(false), dialog.trigger, false)}
        </Modal>,
      document.body,
    )}
  </li>
}
