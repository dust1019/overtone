import { Disc3, Download, Ellipsis, ListPlus, Pencil, Trash2, UserRound } from 'lucide-react'
import { Link, useLocation } from 'react-router'
import { useCallback, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { errorText } from './api'
import { useCollections } from './collections'
import { isTrackCachedOnDevice, useDeviceCache } from './device-cache'
import { browserDownloadPath, downloadKey, localDownloadId } from './device-downloads'
import { DownloadSpinner, useDownload } from './downloads'
import { entityPath, trackAlbum, trackArtists } from './metadata-links'
import { asLocal, type EntityKind, type EntityRef, type Track } from './model'
import { IconButton } from './ui'
import { desktop } from './windows'
import './collection-layout.css'

const menuTarget = '[role="menuitem"]:not([aria-disabled=true]):not(:disabled), button:not(:disabled), a[href]'

export function CollectionMenu({ label = '更多操作', children, popupClassName = '' }: {
  label?: string
  popupClassName?: string
  children: (close: (restoreFocus?: boolean) => void, trigger: HTMLButtonElement) => ReactNode
}) {
  const [trigger, setTrigger] = useState<HTMLButtonElement | null>(null)
  const popup = useRef<HTMLDialogElement>(null)
  const id = useId()

  const close = useCallback((restoreFocus = true) => {
    setTrigger(null)
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
  }, [trigger])

  useLayoutEffect(() => {
    const menu = popup.current
    if (!trigger || !menu) return

    function position() {
      if (!trigger || !menu) return
      const rect = trigger.getBoundingClientRect()
      const { clientWidth: width, clientHeight: height } = document.documentElement
      const bounds = menu.getBoundingClientRect()
      const margin = 10
      const gap = 6
      const beside = trigger.closest('.sidebar') && rect.right + gap + bounds.width <= width - margin
      const left = beside ? rect.right + gap : rect.right - bounds.width
      const top = beside ? rect.top
        : rect.bottom + gap + bounds.height <= height - margin ? rect.bottom + gap : rect.top - gap - bounds.height

      menu.style.left = Math.max(margin, Math.min(left, width - bounds.width - margin)) + 'px'
      menu.style.top = Math.max(margin, Math.min(top, height - bounds.height - margin)) + 'px'
    }

    function onPointerDown(event: PointerEvent) {
      if (event.target instanceof Node && !menu?.contains(event.target) && !trigger?.contains(event.target)) close(false)
    }

    position()
    const first = menu.querySelector<HTMLElement>(menuTarget) ?? menu
    first.focus({ preventScroll: true })
    const visibility = new IntersectionObserver(([entry]) => {
      if (entry && !entry.isIntersecting) close(false)
    })
    visibility.observe(trigger)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('pointerdown', onPointerDown, true)

    return () => {
      visibility.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [trigger, close])

  function onMenuKeyDown(event: KeyboardEvent<HTMLDialogElement>) {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab') {
      close()
      return
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return

    const options = [...event.currentTarget.querySelectorAll<HTMLElement>(menuTarget)]
    if (!options.length) return
    const current = options.findIndex(option => option === document.activeElement)
    let next = current
    if (event.key === 'Home') next = 0
    if (event.key === 'End') next = options.length - 1
    if (event.key === 'ArrowDown') next = (current + 1) % options.length
    if (event.key === 'ArrowUp') next = current <= 0 ? options.length - 1 : current - 1
    event.preventDefault()
    options[next]?.focus()
  }

  return <span className="collection-menu">
    <IconButton label={label} className="collection-menu-trigger" id={id + '-trigger'} aria-haspopup="menu"
      aria-expanded={Boolean(trigger)} aria-controls={trigger ? id : undefined} onClick={event => {
        if (trigger) close()
        else setTrigger(event.currentTarget)
      }} onKeyDown={event => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          setTrigger(event.currentTarget)
        }
      }}>
      <Ellipsis size={19} aria-hidden="true" />
    </IconButton>
    {trigger && createPortal(
      <dialog ref={popup} className={'collection-menu-popover ' + popupClassName} open tabIndex={-1} onKeyDown={onMenuKeyDown}
        onCancel={event => { event.preventDefault(); close() }}>
        <div id={id} className="collection-menu-items" role="menu" aria-labelledby={id + '-trigger'}>{children(close, trigger)}</div>
      </dialog>,
      document.body,
    )}
  </span>
}


export function localSong(track: Track): Track | undefined {
  if (!track.source) return track
  return track.localTrack ?? (track.localTrackId ? asLocal(track, track.localTrackId) : undefined)
}

type CloseActions = (restoreFocus?: boolean) => void

function SongEntityAction({ kind, entity, source, localTrackId, artist, close, menu, children }: {
  kind: EntityKind
  entity?: EntityRef
  source?: string
  localTrackId?: string
  artist?: string
  close: CloseActions
  menu?: boolean
  children: ReactNode
}) {
  const location = useLocation()
  const role = menu ? 'menuitem' : undefined
  if (!entity) return <button type="button" role={role} disabled>{children}</button>

  const search = new URLSearchParams({ name: entity.name })
  if (artist) search.set('artist', artist)
  if (localTrackId) search.set('track', localTrackId)
  const id = entity.id
  let destination = '/resolve/' + kind + '?' + search
  if (source && id) destination = '/online/' + encodeURIComponent(source) + '/' + kind + '/' + encodeURIComponent(id) + '?' + search
  if (!source && id) destination = entityPath(kind, id)

  return <Link to={destination} role={role} replace={location.state?.overtonePlayer === true}
    state={{ entityHint: { name: entity.name, artist: artist ? { id: '', name: artist } : undefined } }}
    onClick={event => {
      if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey) close(false)
    }}>
    {children}
  </Link>
}

export function SongActionItems({ track, close, trigger, onEdit, onRemove, menu, offline }: {
  track: Track
  close: CloseActions
  trigger: HTMLElement
  onEdit?: () => void
  onRemove?: () => void
  menu?: boolean
  offline?: boolean
}) {
  const { choosePlaylist, notify } = useCollections()
  const cache = useDeviceCache()
  const { job, deviceDownloads } = useDownload(track)
  const downloadDescription = useId()
  const local = localSong(track)
  const shown = local ?? track
  const artist = shown.artists?.length || shown.artist?.trim() ? trackArtists(shown)[0] : undefined
  const album = trackAlbum(shown)
  const source = local ? undefined : track.source
  const role = menu ? 'menuitem' : undefined
  const localId = localDownloadId(track, job)
  const pendingDownload = localId ? cache.pending.get(localId) : undefined
  const browserId = !cache.supported ? localId : undefined
  const waitingForLocal = deviceDownloads?.requests.has(downloadKey(track.source, track.id))
  const downloadLabel = cache.supported ? '下载至本设备' : '下载到本地'
  const cached = cache.supported && isTrackCachedOnDevice(track, cache.tracks, localId)
  const downloading = !cached && !offline && Boolean(waitingForLocal || (pendingDownload && !pendingDownload.error))
  let downloadUnavailable: string | undefined
  if (cached) downloadUnavailable = '已在本设备'
  else if (offline) downloadUnavailable = '离线时无法下载'
  else if (downloading) downloadUnavailable = !localId ? '等待 NAS 入库' : cache.supported ? '正在下载至本设备' : '正在准备浏览器下载'
  const downloadContent = <>
    <span>{downloadLabel}{downloadUnavailable && <small id={downloadDescription}>{downloadUnavailable}</small>}</span>
    {downloading ? <DownloadSpinner size={17} /> : <Download size={17} aria-hidden="true" />}
  </>

  async function downloadToDevice() {
    if (downloadUnavailable) return
    close()
    if (!cache.supported || !localId) {
      deviceDownloads?.start(track)
      if (deviceDownloads) notify(cache.supported ? '入库后将自动下载至本设备' : '正在准备下载，入库后将交给浏览器')
      return
    }
    try {
      const download = cache.saveTrack(localId)
      if (!desktop) notify('已开始下载至本设备')
      const result = await download
      notify(desktop ? '已加入本设备下载队列' : result === 'alreadySaved' ? '已在本设备' : '已下载至本设备')
    } catch (cause) {
      notify(errorText(cause, '无法下载至本设备'), 'error')
    }
  }

  return <div className="song-action-items" role={menu ? 'none' : undefined}>
    <button type="button" role={role} disabled={!onEdit || offline} onClick={() => {
      close()
      onEdit?.()
    }}><Pencil size={17} aria-hidden="true" />编辑歌曲信息</button>
    <button type="button" role={role} disabled={!local || offline} onClick={() => {
      if (!local || offline) return
      close()
      choosePlaylist(local, () => { if (trigger.isConnected) trigger.focus({ preventScroll: true }) })
    }}><ListPlus size={17} aria-hidden="true" />添加至歌单</button>
    <SongEntityAction kind="artists" entity={offline ? undefined : artist} source={source} close={close} menu={menu}>
      <UserRound size={17} aria-hidden="true" />查看歌手
    </SongEntityAction>
    <SongEntityAction kind="albums" entity={offline ? undefined : album} source={source} localTrackId={track.source ? local?.id : undefined}
      artist={shown.albumArtist || artist?.name} close={close} menu={menu}>
      <Disc3 size={17} aria-hidden="true" />查看专辑
    </SongEntityAction>
    {browserId && !downloadUnavailable
      ? <a href={browserDownloadPath(browserId)} download role={role} className="song-device-download"
        onClick={() => close()}>{downloadContent}</a>
      : <button type="button" role={role} className="song-device-download" aria-label={downloadLabel} aria-busy={downloading || undefined}
        aria-describedby={downloadUnavailable ? downloadDescription : undefined} disabled={Boolean(downloadUnavailable)}
        onClick={() => void downloadToDevice()}>{downloadContent}</button>}
    {onRemove && <button type="button" role={role} className="danger" onClick={() => {
      close()
      onRemove()
    }}><Trash2 size={17} aria-hidden="true" />从歌单移除</button>}
  </div>
}
