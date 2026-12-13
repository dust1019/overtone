import { isAndroid, native } from './platform'
import { API, RELEASE_PATH, type Download, type EntityKind, type EntityResult, type MusicEntity, type LyricLine, type Playlist, type PlayMode, type Release, type Source, type Track, type TrackFeed, type TracksResult, type UserLoginActivity, type UserProfile } from './model'

export const SESSION_REVOKED = 'mymusic:session-revoked'
let account: string | undefined
let requestGeneration = 0

export function setRequestAccount(userId?: string) {
  if (userId === account) return
  account = userId
  requestGeneration++
  recentRequests.clear()
}

export type AppPackage =
  | { status: 'ready'; versionName: string; size: number; downloadPath: string }
  | { status: 'unpublished' | 'error' }

export class ApiError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter?: number) {
    super(message)
    this.name = 'ApiError'
  }
}

const fallbackMessages: Record<number, string> = {
  0: '暂时连接不上 overtone',
  401: '请检查用户名或重新登录',
  403: '当前操作无法完成',
  404: '内容暂不可用',
  409: '这项操作已完成或正在进行',
  429: '操作过于频繁，请稍后重试',
  502: '音乐服务器暂时无法连接',
  503: '服务暂不可用，请稍后重试',
}

export function errorText(error: unknown, fallback: string) {
  return error instanceof Error && error.message ? error.message : fallback
}

export function isConnectionError(error: unknown) {
  return error instanceof ApiError && [0, 502, 503, 504].includes(error.status)
}

function fail(status: number, data: unknown): never {
  const value = data as { detail?: unknown; message?: unknown; retryAfter?: unknown } | null | undefined
  const detail = value?.detail ?? value?.message
  const message = typeof detail === 'string' && /[\u3400-\u9fff]/.test(detail)
    ? detail
    : fallbackMessages[status] ?? '暂时无法完成操作，请重试'
  const seconds = value?.retryAfter
  const retryAfter = status === 429 && typeof seconds === 'number' && Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined
  throw new ApiError(status, message, retryAfter)
}

async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal): Promise<T> {
  const pathname = path.startsWith('/') ? path : `${API}/${path}`
  const generation = requestGeneration
  let status: number
  let data: unknown
  try {
    if (isAndroid) {
      ({ status, data } = await native.request({ path: pathname, method, body }))
    } else {
      const response = await fetch(pathname, {
        method,
        signal,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: {
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(account && !['auth/session', 'auth/login'].includes(path) ? { 'X-MyMusic-User': account } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
      status = response.status
      if (response.headers.get('Content-Type')?.includes('application/json')) {
        data = await response.json()
      } else if (response.ok && response.status !== 204) {
        status = 502
      }
    }
  } catch {
    throw new ApiError(0, fallbackMessages[0]!)
  }
  if (signal?.aborted) throw signal.reason
  if (generation !== requestGeneration) throw new ApiError(409, '账号已切换')
  if (status === 401 && !pathname.startsWith(`${API}/auth/`)) {
    window.dispatchEvent(new Event(SESSION_REVOKED))
  }
  if (status < 200 || status >= 300) return fail(status, data)
  if (method !== 'GET' && /^playlists(?:\/|$)/.test(path)) window.dispatchEvent(new Event('overtone:playlist-change'))
  return data as T
}

function params(values: Record<string, string | number>) {
  return new URLSearchParams(Object.entries(values).map(([key, value]) => [key, String(value)]))
}

const part = encodeURIComponent

const recentRequests = new Map<string, { expires: number; value: Promise<unknown> }>()

function cachedRequest<T>(path: string, lifetime: number) {
  const cached = recentRequests.get(path)
  if (cached && cached.expires > Date.now()) return cached.value as Promise<T>
  const value = request<T>(path)
  recentRequests.set(path, { expires: Infinity, value })
  if (recentRequests.size > 64) recentRequests.delete(recentRequests.keys().next().value!)
  void value.then(() => {
    const current = recentRequests.get(path)
    if (current?.value === value) current.expires = Date.now() + lifetime
  }, () => {
    if (recentRequests.get(path)?.value === value) recentRequests.delete(path)
  })
  return value
}

for (const event of ['mymusic:track', 'mymusic:download', SESSION_REVOKED]) {
  window.addEventListener(event, () => recentRequests.clear())
}

export const api = {
  connection: () => request<{ active: 'lan' | 'wan' | 'p2p' | 'unknown'; origins: { lan: string | null; wan: string | null; p2p: null } }>('connection'),
  session: () => request<{ authenticated: boolean; user: UserProfile }>('auth/session'),
  login: (username: string) => { recentRequests.clear(); return request<{ user: UserProfile }>('auth/login', 'POST', { username }) },
  logout: () => { recentRequests.clear(); return request('auth/logout', 'POST') },
  editProfile: (values: { avatar: string | null }) => request<{ user: UserProfile }>('auth/profile', 'PATCH', values),
  users: () => request<{ users: UserProfile[] }>('users'),
  createUser: (username: string) => request<UserProfile>('users', 'POST', { username }),
  loginActivity: () => request<{ users: UserLoginActivity[] }>('users/login-activity'),
  deleteUser: (id: string) => request(`users/${part(id)}`, 'DELETE'),
  pendingFavorites: () => request<{ pending: { source: string; id: string }[] }>('favorites/online'),
  invalidateOnlineDetails: () => {
    for (const path of recentRequests.keys()) if (['online/entity?', 'online/entity/artist-tracks?', 'online/search?'].some(prefix => path.startsWith(prefix))) recentRequests.delete(path)
  },
  favoriteOnline: (source: string, id: string) => request<Download>(`favorites/online/${part(source)}/${part(id)}`, 'PUT'),
  library: (query = '', limit = 60, offset = 0, sort = '', descending = false, titleOnly = false) => {
    const path = `library?${params({ query, limit, offset, sort, descending: Number(descending), ...(titleOnly ? { field: 'title' } : {}) })}`
    return query ? cachedRequest<TracksResult>(path, 10_000) : request<TracksResult>(path)
  },
  recent: (limit = 20, offset = 0, cursor?: string) =>
    request<TrackFeed>(`library/recent?${params({ limit, offset, ...(cursor ? { cursor } : {}) })}`),
  entities: (kind: EntityKind, query = '', sort = 'name', descending = false, limit = 36, offset = 0, artistId = '') => {
    const path = `library/${kind}?${params({ query, sort, descending: Number(descending), limit, offset, ...(artistId ? { artistId } : {}) })}`
    return artistId ? cachedRequest<EntityResult>(path, 10_000) : request<EntityResult>(path)
  },
  entity: (kind: EntityKind, id: string) => cachedRequest<MusicEntity>(`library/${kind}/${part(id)}`, 10_000),
  entityTracks: (kind: EntityKind, id: string, limit = 60, offset = 0, sort = '', descending = false) =>
    cachedRequest<TracksResult>(`library/${kind}/${part(id)}/tracks?${params({ limit, offset, ...(sort ? { sort, descending: Number(descending) } : {}) })}`, 10_000),
  matchEntity: (kind: EntityKind, name: string, artist = '') =>
    cachedRequest<{ entity: MusicEntity | null }>(`library/match?${params({ kind, name, artist })}`, 15_000),
  editEntity: (kind: EntityKind, id: string, values: { name?: string; description?: string; year?: string }) =>
    request<MusicEntity>(`library/${kind}/${part(id)}`, 'PATCH', values),
  matchEntityArt: (kind: EntityKind, id: string) => request<MusicEntity>(`library/${kind}/${part(id)}/match-art`, 'POST'),
  mergeArtist: (id: string, targetId: string) => request<MusicEntity>(`library/artists/${part(id)}/merge`, 'POST', { targetId }),
  onlineEntity: (kind: EntityKind, source: string, id: string) =>
    cachedRequest<MusicEntity>(`online/entity?${params({ kind, source, id })}`, 10_000),
  onlineArtistTracks: (source: string, id: string, offset: number) =>
    cachedRequest<{ tracks: Track[]; albumTotal: number; failedAlbums: number; resolvedAlbums: number }>(`online/entity/artist-tracks?${params({ source, id, offset })}`, 10_000),
  stats: () => request<{ total: number; albumCount: number; artistCount: number; sizeBytes: number }>('library/stats'),
  track: (id: string) => request<Track>(`tracks/${part(id)}`),
  previewTechnical: (id: string, source: string) => request<{ format?: string }>(`online/technical?${params({ id, source })}`),
  technical: (id: string) => request<{ format?: string; bitrate?: number; sampleRate?: number; bitDepth?: number }>(`tracks/${part(id)}/technical`),
  editTrack: (id: string, values: { title?: string; artist?: string; album?: string; albumArtist?: string; lyrics?: string }) => request<Track>(`tracks/${part(id)}`, 'PATCH', values),
  autoCover: (id: string) => request<Track>(`tracks/${part(id)}/auto-cover`, 'POST'),
  rescanTrack: (id: string) => request<Track>(`tracks/${part(id)}/rescan`, 'POST'),
  matchTrack: (id: string, kind: 'lyrics' | 'cover', song: { id: string; source: string }) => request<Track>(`tracks/${part(id)}/match?kind=${kind}`, 'POST', song),
  favorites: (limit?: number, offset = 0, descending = true) => request<TracksResult>(limit === undefined ? 'favorites' : `favorites?${params({ limit, offset, descending: Number(descending) })}`),
  setFavorite: (id: string, favorite: boolean) =>
    request(`favorites/${part(id)}`, favorite ? 'PUT' : 'DELETE'),
  playlists: () => request<{ playlists: Playlist[] }>('playlists'),
  playlist: (id: string) => request<Playlist>(`playlists/${part(id)}`),
  createPlaylist: (name: string, trackId?: string, albumId?: string) => request<Playlist>('playlists', 'POST', { name, trackId, albumId }),
  editPlaylist: (id: string, values: { name: string }) => request<Playlist>(`playlists/${part(id)}`, 'PATCH', values),
  orderPlaylistTracks: (id: string, ids: string[], previous: string[]) => request<Playlist>(`playlists/${part(id)}/order`, 'PUT', { ids, previous }),
  appDownloads: () => request<Record<'android' | 'windows', AppPackage>>('app-downloads'),
  restorePlaylist: (id: string) => request<Playlist>(`playlists/${part(id)}/restore`, 'POST'),
  deletePlaylist: (playlistId: string) => request(`playlists/${part(playlistId)}`, 'DELETE'),
  setPlaylistTrack: (playlistId: string, trackId: string, included: boolean) =>
    request(`playlists/${part(playlistId)}/tracks/${part(trackId)}`, included ? 'PUT' : 'DELETE'),
  addPlaylistAlbum: (playlistId: string, albumId: string) =>
    request<Playlist>(`playlists/${part(playlistId)}/albums/${part(albumId)}`, 'PUT'),
  history: (limit = 100, offset = 0) => request<TracksResult>(`history?${params({ limit, offset })}`),
  recentHistory: (limit: number, cursor?: string) =>
    request<TrackFeed>(`history/recent?${params({ limit, ...(cursor ? { cursor } : {}) })}`),
  recordPlay: (trackId: string, source: string | undefined, ownerId: string) => request('history', 'POST', {
    id: globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
    trackId, source, ownerId,
  }),
  preferences: () => request<{ mode: PlayMode }>('preferences'),
  setMode: (mode: PlayMode) => request<{ mode: PlayMode }>('preferences', 'PATCH', { mode }),
  sources: () => cachedRequest<{ sources: Source[] }>('online/sources', 60_000),
  search: (query: string, source: string, page: number, pageSize = 30) =>
    cachedRequest<TracksResult & { page: number }>(`online/search?${params({ query, source, page, pageSize })}`, 60_000),
  searchEntities: (query: string, source: string, page: number, category: EntityKind) =>
    cachedRequest<EntityResult & { page: number }>(`online/search?${params({ query, source, page, category })}`, 60_000),
  preview: (id: string, source: string, excludedQualities: string[], signal: AbortSignal) =>
    request<{ audioUrl: string; lyricsUrl?: string; quality?: string }>('online/preview', 'POST', { id, source, excludedQualities }, signal),
  lyrics: (path: string) => request<{ lines: LyricLine[] }>(path),
  addAlbumDownload: (id: string, source: string) =>
    request<{ downloads: Download[]; queuedCount: number; existingCount: number; activeCount?: number }>('online/album-download', 'POST', { id, source }),
  downloads: (details = false) => request<{ downloads: Download[]; history?: Download[] }>(details ? 'downloads?details=true' : 'downloads'),
  downloadTasks: (view: 'active' | 'complete' | 'history', limit: number, offset: number, signal?: AbortSignal) =>
    request<{ tasks: Download[]; total: number }>(`downloads/tasks?${params({ view, limit, offset })}`, 'GET', undefined, signal),
  retryDownloadTask: (taskId: number) =>
    request<{ upstreamId: number }>(`downloads/tasks/${taskId}/retry`, 'POST'),
  addDownload: (id: string, source: string) => request<Download>('downloads', 'POST', { id, source }),
  release: () => request<unknown>(RELEASE_PATH),
}
