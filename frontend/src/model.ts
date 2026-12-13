export type PlayMode = 'shuffle' | 'sequential' | 'repeat-one'
export type DownloadStatus = 'idle' | 'downloading' | 'downloaded' | 'failed'

export type EntityKind = 'artists' | 'albums'
export type SearchCategory = 'songs' | EntityKind

export interface EntityRef {
  id: string
  name: string
}

export interface EntityHint {
  name: string
  artUrl?: string
  artist?: EntityRef
  localId?: string
}

export interface MusicEntity extends EntityRef {
  artUrl?: string
  trackCount?: number
  visibleTrackCount?: number
  missingTrackCount?: number
  localAlbum?: (EntityRef & { trackCount?: number }) | null
  localEntity?: (EntityRef & { trackCount?: number; artUrl?: string }) | null
  localTrackCount?: number
  localTracks?: Track[]
  albumCount?: number
  addedAt?: string
  durationMs?: number
  year?: string
  artist?: EntityRef
  description?: string
  albums?: MusicEntity[]
  tracks?: Track[]
}

export interface EntityResult {
  items: MusicEntity[]
  total: number
}

export interface Track {
  id: string
  title: string
  artist?: string
  album?: string
  albumArtist?: string
  nas?: boolean
  lossless?: boolean | null
  artists?: EntityRef[]
  albumRef?: EntityRef
  trackNumber?: number
  discNumber?: number
  releaseYear?: string
  durationMs?: number
  artUrl?: string
  audioUrl?: string
  lyricsUrl?: string
  favorite?: boolean
  mediaRevision?: string
  size?: number
  format?: string
  bitrate?: number
  addedAt?: string
  playedAt?: string
  playCount?: number
  source?: string
  localTrackId?: string
  localTrack?: Track
  downloadStatus?: DownloadStatus
  offline?: boolean
}

export interface TracksResult {
  tracks: Track[]
  total: number
}

export interface TrackFeed extends TracksResult {
  nextCursor: string | null
}

export interface Source {
  id: string
  name: string
}

export interface Playlist {
  id: string
  name: string
  trackIds: string[]
  addedAt?: string
  trackAddedAt?: Record<string, string>
  tracks?: Track[]
  artUrl?: string
}

export interface LyricLine {
  timeMs: number
  timed?: boolean
  text: string
  words?: { timeMs: number; text: string }[]
}

export interface Download {
  id: string
  source: string
  status: DownloadStatus
  queued?: boolean
  trackId?: string
  error?: string
  title?: string
  artist?: string
  submittedAt?: string
  updatedAt?: string
  sizeBytes?: number
  format?: string
  album?: string
  upstreamId?: number
  stage?: string
  historyId?: string | number
  transferConfirmed?: boolean
  requested?: boolean
}

export interface Release {
  versionName: string
  versionCode: number
  publishedAt: string
  notes: string
  sha256: string
}

export const API = '/api/v1'
export const APK_PATH = '/download/mymusic.apk'
export const RELEASE_PATH = '/download/version.json'
export const MODE_ORDER: PlayMode[] = ['shuffle', 'sequential', 'repeat-one']
export type UserProfile = { id: string; username: string; role: 'admin' | 'member'; avatarUrl?: string }
export type LoginActivity = { at: string; ip: string | null; platform: 'web' | 'android' | 'windows'; entry: 'lan' | 'wan' }
export type UserLoginActivity = { id: string; username: string; logins: LoginActivity[] }
export const MODE_LABEL: Record<PlayMode, string> = {
  shuffle: '随机播放',
  sequential: '顺序播放',
  'repeat-one': '单曲循环',
}

export function trackPath(id: string, resource: string) {
  return `${API}/tracks/${encodeURIComponent(id)}/${resource}`
}

export function audioPath(track: Track) {
  if (track.audioUrl) return track.audioUrl
  const path = trackPath(track.id, 'audio')
  return track.mediaRevision ? `${path}?revision=${encodeURIComponent(track.mediaRevision)}` : path
}

export function trackKey(track: Track) {
  return track.source ? `${track.source}:${track.id}` : track.id
}

export function asLocal(track: Track, localId: string) {
  return {
    id: localId,
    title: track.title,
    artist: track.artist,
    album: track.album,
    durationMs: track.durationMs,
    artUrl: trackPath(localId, 'art'),
  }
}

const megabytes = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

export function formatMegabytes(bytes: number) {
  return `${megabytes.format(bytes / (1024 * 1024))} MB`
}

export function formatTime(timeMs: number | undefined) {
  if (timeMs === undefined || !Number.isFinite(timeMs)) return '–:––'
  const totalSeconds = Math.max(0, Math.floor(timeMs / 1000))
  return `${Math.floor(totalSeconds / 60)}:${String(totalSeconds % 60).padStart(2, '0')}`
}
