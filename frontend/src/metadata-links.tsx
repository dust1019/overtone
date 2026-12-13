import { createContext, Fragment, useContext, useEffect, useState, type MouseEvent, type ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import type { EntityHint, EntityKind, EntityRef, Track } from './model'
import { isAndroid, MOBILE_TRACK_MEDIA } from './platform'

const TrackNavigation = createContext(false)

export function TrackNavigationProvider({ children }: { children: ReactNode }) {
  const [mobile, setMobile] = useState(() => isAndroid || matchMedia(MOBILE_TRACK_MEDIA).matches)
  useEffect(() => {
    if (isAndroid) return
    const media = matchMedia(MOBILE_TRACK_MEDIA)
    const update = () => setMobile(media.matches)
    update()
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])
  return <TrackNavigation.Provider value={mobile}>{children}</TrackNavigation.Provider>
}

export function useMobileLayout() { return useContext(TrackNavigation) }

export function entityPath(kind: EntityKind, id: string) {
  return `/library/${kind}/${encodeURIComponent(id)}`
}

function onlineEntityPath(kind: EntityKind, source: string, entity: EntityRef, artist?: string) {
  const search = new URLSearchParams({ name: entity.name })
  if (artist) search.set('artist', artist)
  return `/online/${encodeURIComponent(source)}/${kind}/${encodeURIComponent(entity.id)}?${search}`
}

export function trackArtists(track: Track): EntityRef[] {
  if (track.artists?.length) return track.artists
  return (track.artist || '未知歌手').split(/[、，；;]|,\s+|\s+(?:\/|feat\.?|ft\.?)\s+/i)
    .map(name => name.trim()).filter(Boolean).map(name => ({ id: '', name }))
}

export function trackAlbum(track: Track): EntityRef | undefined {
  return track.albumRef ?? (track.album ? { id: '', name: track.album } : undefined)
}

export function EntityLink({ entity, kind, onlineSource, artist, offline, localTrackId, onNavigate, className = '', children }: {
  entity: EntityRef & { artUrl?: string; artist?: EntityRef }; kind: EntityKind; onlineSource?: string; artist?: string; offline?: boolean
  localTrackId?: string; onNavigate?: () => void; className?: string; children?: React.ReactNode
}) {
  const location = useLocation()
  const content = children ?? entity.name
  if (offline || (onlineSource && !entity.id)) return <span className={className}>{content}</span>

  const search = new URLSearchParams({ name: entity.name })
  if (artist) search.set('artist', artist)
  if (localTrackId) search.set('track', localTrackId)
  const destination = onlineSource ? onlineEntityPath(kind, onlineSource, entity, artist)
    : entity.id ? entityPath(kind, entity.id) : `/resolve/${kind}?${search}`
  const entityHint: EntityHint = {
    name: entity.name, artUrl: entity.artUrl, artist: entity.artist ?? (artist ? { id: '', name: artist } : undefined),
  }
  function follow(event: MouseEvent<HTMLAnchorElement>) {
    if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey) onNavigate?.()
  }
  return <Link replace={location.state?.overtonePlayer === true} className={`metadata-link ${className}`} to={destination} state={{ entityHint }} onClick={follow}>{content}</Link>
}

type TrackLinks = { track: Track; offline?: boolean; onlineSource?: string; onNavigate?: () => void; playerPage?: boolean }

export function ArtistLinks({ track, offline, onlineSource, onNavigate, playerPage }: TrackLinks) {
  const mobile = useContext(TrackNavigation)
  const local = !onlineSource && track.localTrack
  return trackArtists(local || track).map((artist, index) => <Fragment key={`${artist.id}:${artist.name}:${index}`}>
    {index > 0 && <span>、</span>}
    <EntityLink kind="artists" entity={track.source && !onlineSource && !local ? { ...artist, id: '' } : artist}
      onlineSource={onlineSource} offline={offline || (mobile && !playerPage)} onNavigate={onNavigate} />
  </Fragment>)
}

export function AlbumLink({ track, offline, onlineSource, onNavigate, playerPage }: TrackLinks) {
  const mobile = useContext(TrackNavigation)
  const local = !onlineSource && track.localTrack
  const displayed = local || track
  const album = trackAlbum(displayed)
  return album && <EntityLink kind="albums" offline={offline || (mobile && !playerPage)} onNavigate={onNavigate} onlineSource={onlineSource}
    entity={track.source && !local && !onlineSource ? { ...album, id: '' } : album}
    localTrackId={onlineSource || !track.source ? undefined : track.localTrackId}
    artist={displayed.albumArtist || trackArtists(displayed)[0]?.name} />
}
