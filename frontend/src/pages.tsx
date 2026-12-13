import { desktop, deviceLibraryName, type OfflineLibrary } from './windows'
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type HTMLAttributes, type ReactNode } from 'react'
import { Check, ChevronDown, ChevronLeft, ChevronRight, Download, FolderOpen, HardDrive, Heart, ListMusic, LoaderCircle, Play, Plus, Search, Shuffle, Trash2 } from 'lucide-react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { ApiError, api, errorText } from './api'
import { catalogNumber, DisplayControls, SortButton, type CatalogView } from './catalog-display'
import { useCollections } from './collections'
import { EntityGrid } from './entity-grid'
import { ArtistLinks } from './metadata-links'
import { formatMegabytes, formatTime, trackKey, type EntityKind, type MusicEntity, type SearchCategory, type UserProfile, type Track, type TrackFeed, type TracksResult } from './model'
import { fromOfflineTrack, isAndroid, native } from './platform'
import { usePlayback } from './player'
import { DownloadButton, DownloadSpinner, OnlineFavoriteButton, SearchDownloadButton, useDownload } from './downloads'
import { PlaylistManagement } from './navigation'
import { CollectionHero, CollectionTracks } from './collection-layout'
import { LibraryTrackRow } from './track-tools'
import { AvatarCrop } from './avatar-crop'
import type { AndroidUpdate } from './android-update'
import { ResourceSection, useResource } from './resources'
import { Cover, Empty, ErrorState, FavoriteButton, IconButton, Loading, Modal } from './ui'

const DeviceLibraryIcon = desktop ? HardDrive : Download
const PAGE_SIZE = 60
const LIBRARY_REFRESH = 12_000

export function useLoad<T>(load: () => Promise<T>, refreshMs = 0, refreshEvent?: string, keepPrevious = false) {
  const [state, setState] = useState<{ value?: T; error?: string }>({})
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let active = true
    let request = 0
    async function run() {
      const sequence = ++request
      try {
        const value = await load()
        if (active && request === sequence) setState({ value })
      } catch (cause) {
        if (active && request === sequence) setState((previous) => ({ ...previous, error: errorText(cause, '暂时无法载入') }))
      }
    }
    setState(previous => keepPrevious ? { value: previous.value } : {})
    void run()
    window.addEventListener('mymusic:download', run)
    window.addEventListener('mymusic:history', run)
    window.addEventListener('mymusic:track', run)
    if (refreshEvent) window.addEventListener(refreshEvent, run)
    const timer = refreshMs ? setInterval(() => { if (!document.hidden) void run() }, refreshMs) : undefined
    return () => {
      active = false
      clearInterval(timer)
      window.removeEventListener('mymusic:download', run)
      window.removeEventListener('mymusic:history', run)
      window.removeEventListener('mymusic:track', run)
      if (refreshEvent) window.removeEventListener(refreshEvent, run)
    }
  }, [load, refreshMs, refreshEvent, revision, keepPrevious])
  return { ...state, loading: state.value === undefined && state.error === undefined, retry: () => setRevision((value) => value + 1) }
}

export function usePageParameters() {
  const [params, setParams] = useSearchParams()
  const number = Number(params.get('page'))
  const page = Number.isSafeInteger(number) && number > 0 ? number : 1
  function update(values: Record<string, string>, resetPage = true) {
    const next = new URLSearchParams(params)
    if (resetPage) next.delete('page')
    Object.entries(values).forEach(([key, value]) => { if (value) next.set(key, value); else next.delete(key) })
    if (params.toString() !== next.toString()) setParams(next)
  }
  return { params, page, update, setPage: (next: number) => update({ page: next > 1 ? String(next) : '' }, false) }
}

export function TrackList({ items, offline, numbered, numberOffset, descendingTotal, view = 'list', playlist, paged, searchDownload, playbackItems = items, onDeleteOffline }: {
  items: Track[]; offline?: boolean; numbered?: boolean; numberOffset?: number; descendingTotal?: number; view?: CatalogView
  playlist?: { context: (track: Track, target: HTMLElement) => void; selection?: (track: Track) => ReactNode }
  paged?: boolean; searchDownload?: boolean; playbackItems?: Track[]
  onDeleteOffline?: (track: Track, trigger: HTMLElement) => void
}) {
  const playback = usePlayback()
  const collection = useCollections()
  const [visible, setVisible] = useState(120)
  const rendered = paged ? items : items.slice(0, visible)
  return (<>
    {playlist && view === 'list' && <div className="playlist-track-header" aria-hidden="true">
      <span>序号</span><span>歌曲及歌手</span><span>专辑</span><span>时长</span><span>操作</span>
    </div>}
    <ul className={`track-list${playlist ? ' playlist-track-list' : ''}${view === 'grid' ? ' track-card-grid' : ''}`} aria-label={playlist ? '歌单歌曲' : undefined}>
      {rendered.map((track, index) => {
        const position = catalogNumber((numberOffset ?? 0) + index, descendingTotal)
        if (track.source) return <OnlineRow key={paged ? trackKey(track) : `${trackKey(track)}:${index}`} track={track}
          searchDownload={searchDownload} catalogPosition={numberOffset !== undefined ? position : undefined} />
        return <LibraryTrackRow editTarget={offline ? undefined : track} key={playlist || paged ? trackKey(track) : `${trackKey(track)}:${index}`} track={track} offline={offline} numbered={numbered}
          onDeleteOffline={onDeleteOffline ? trigger => onDeleteOffline(track, trigger) : undefined}
          rowContext={playlist ? target => playlist.context(track, target) : undefined}
          catalogPosition={!playlist && (numberOffset !== undefined || numbered) ? position : undefined}
          playlistPosition={playlist ? index + 1 : undefined} selection={playlist?.selection?.(track)}
          current={playback.track?.id === track.id && !playback.track.source} onPlay={() => {
            const local = playbackItems.filter(item => !item.source)
            void playback.playTrack(local, local.indexOf(track), { offline })
          }}
          leadingAction={!offline && <FavoriteButton active={collection.favorite(track)} onClick={() => collection.toggleFavorite(track)} />}
          downloadAction={searchDownload && <SearchDownloadButton track={track} />} />
      })}
    </ul>
    {rendered.length < items.length && <button type="button" className="secondary-button" onClick={() => setVisible(size => size + 120)}>加载更多歌曲</button>}
  </>)
}

export function TrackResults({ loading, error, retry, tracks, empty, numbered, numberOffset, view }: {
  loading?: boolean; error?: string; retry?: () => void; tracks?: Track[]; empty: string;
  numbered?: boolean; numberOffset?: number; view?: CatalogView
}) {
  return (
    <>
      {loading && <Loading />}
      {error && <ErrorState message={error} retry={retry} />}
      {!!tracks?.length && <TrackList items={tracks} numbered={numbered} numberOffset={numberOffset} view={view} />}
      {tracks && !tracks.length && !error && <Empty title={empty} />}
    </>
  )
}

const loadHome = (cursor?: string) => api.recent(10, 0, cursor)
const loadRecentHistory = (cursor?: string) => api.recentHistory(10, cursor)

function useHomeFeed(load: (cursor?: string) => Promise<TrackFeed>) {
  const rail = useRef<HTMLDivElement>(null)
  const pendingRefresh = useRef(false)
  const inFlight = useRef(false)
  const generation = useRef(0)
  const [feed, setFeed] = useState<TrackFeed & { firstCursor: string | null }>()
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<{ message: string; cursor?: string }>()
  const request = useCallback(async (cursor?: string) => {
    if (!cursor && (rail.current?.scrollLeft ?? 0) > 1) {
      pendingRefresh.current = true
      return
    }
    if (inFlight.current) return
    if (!cursor) pendingRefresh.current = false
    inFlight.current = true
    const sequence = ++generation.current
    setError(undefined)
    setLoading(true)
    try {
      const result = await load(cursor)
      if (sequence !== generation.current) return
      if (!cursor && (rail.current?.scrollLeft ?? 0) > 1) {
        pendingRefresh.current = true
        return
      }
      setFeed(previous => {
        if (cursor && previous) {
          const known = new Set(previous.tracks.map(trackKey))
          return { ...previous, tracks: [...previous.tracks, ...result.tracks.filter(track => !known.has(trackKey(track)))],
            nextCursor: result.nextCursor === cursor ? null : result.nextCursor }
        }
        if (previous?.firstCursor === result.nextCursor && result.nextCursor && previous.total === result.total &&
            result.tracks.every((track, index) => previous.tracks[index] && trackKey(track) === trackKey(previous.tracks[index]!))) {
          return { ...previous, tracks: [...result.tracks, ...previous.tracks.slice(result.tracks.length)] }
        }
        return { ...result, firstCursor: result.nextCursor }
      })
    } catch (cause) {
      if (sequence === generation.current) setError({ message: errorText(cause, '暂时无法载入歌曲'), cursor })
    } finally {
      if (sequence === generation.current) {
        inFlight.current = false
        setLoading(false)
      }
    }
  }, [load])
  useEffect(() => {
    const refresh = () => void request()
    const syncTrack = (event: Event) => {
      const track = (event as CustomEvent<Track>).detail
      if (!track) { refresh(); return }
      setFeed(previous => previous && {
        ...previous,
        tracks: previous.tracks.map(old => trackKey(old) === trackKey(track) ? { ...old, ...track } : old),
      })
    }
    const events = ['mymusic:download', 'mymusic:history']
    events.forEach(event => window.addEventListener(event, refresh))
    window.addEventListener('mymusic:track', syncTrack)
    const timer = window.setInterval(() => { if (!document.hidden) refresh() }, LIBRARY_REFRESH)
    refresh()
    return () => {
      events.forEach(event => window.removeEventListener(event, refresh))
      window.removeEventListener('mymusic:track', syncTrack)
      window.clearInterval(timer)
      generation.current++
      inFlight.current = false
    }
  }, [request])
  return { feed, rail, error, loading, request, pendingRefresh }
}

function HomeTracks({ title, path, model, empty, compact }: {
  title: string; path: string; model: ReturnType<typeof useHomeFeed>; empty: string; compact: boolean
}) {
  const { feed, rail, error, loading, request, pendingRefresh } = model
  const [position, setPosition] = useState(0)
  const compactLimit = isAndroid && path === '/recent' ? 4 : 3
  const tracks = compact ? feed?.tracks.slice(0, compactLimit) : feed?.tracks
  const groupSize = !compact && desktop ? 4 : 5
  const groups = Math.ceil((tracks?.length ?? 0) / groupSize)
  const more = !compact && feed?.nextCursor
  const active = Math.max(0, Math.min(position, groups - 1))
  function stride() {
    const element = rail.current
    const first = element?.querySelector('.track-list > .track-row:first-child')
    const second = element?.querySelector(`.track-list > .track-row:nth-child(${groupSize + 1})`)
    return first && second ? second.getBoundingClientRect().left - first.getBoundingClientRect().left : 0
  }
  function scroll(next: number) {
    if (next < groups) {
      rail.current?.scrollTo({ left: next * stride() })
    } else if (more && !loading && !error) {
      void request(more)
    }
  }
  function scrolled() {
    const left = rail.current?.scrollLeft ?? 0
    const step = stride()
    const group = step > 0 ? Math.min(groups - 1, Math.round(left / step)) : 0
    setPosition(group)
    if (left <= 1 && pendingRefresh.current) void request()
    if (group > 0 && group >= groups - 2 && more && !loading && !error) void request(more)
  }
  return <section className={`recent-section overtone-recent${path === '/history' ? ' home-history' : ''}`} aria-label={title}>
    <div className="section-heading"><h2>{title}</h2><div className="inline-actions">
      {groups > 1 && <span className="home-page-arrows">
        <IconButton label={title + '上一组'} disabled={active === 0} onClick={() => scroll(active - 1)}><ChevronLeft size={18} /></IconButton>
        <IconButton label={title + '下一组'} disabled={active >= groups - 1 && (!more || loading || Boolean(error))}
          onClick={() => scroll(active + 1)}><ChevronRight size={18} /></IconButton>
      </span>}
      <Link to={path}>查看全部 <ChevronRight size={16} /></Link>
    </div></div>
    {!compact && !!tracks?.length && (!desktop || path !== '/history') && <div className="home-track-heading" aria-hidden="true">
      <span>曲目</span><span className="home-album-heading">专辑</span><span>时长</span>
    </div>}
    <div ref={rail} className={groups > 1 ? 'home-track-rail paged' : 'home-track-rail'} onScroll={compact ? undefined : scrolled}>
      {!!tracks?.length && <TrackList items={tracks} playbackItems={feed?.tracks} numberOffset={isAndroid ? undefined : 0} paged />}
      {feed && !feed.tracks.length && !error && <Empty title={empty} />}
    </div>
    {loading && !feed && <Loading />}
    {loading && !!feed && more && active >= groups - 1 && <span className="muted home-feed-status" role="status">正在加载更多歌曲</span>}
    {error && <ErrorState message={error.message} retry={() => void request(error.cursor)} />}
  </section>
}

function HomeLibraryStats() {
  const { value } = useLoad(api.stats, 60_000)
  if (!value) return null
  return <p className="home-library-stats">
    <span><strong>{value.total.toLocaleString('zh-CN')}</strong> 首歌曲</span>
    <span aria-hidden="true">·</span>
    <span><strong>{value.albumCount.toLocaleString('zh-CN')}</strong> 张专辑</span>
  </p>
}

export function Home({ user, compact }: { user: UserProfile; compact: boolean }) {
  const recent = useHomeFeed(loadHome)
  const history = useHomeFeed(loadRecentHistory)
  const value = recent.feed
  const player = usePlayback()
  const { notify } = useCollections()
  const [starting, setStarting] = useState(false)
  const fullArtwork = !compact || isAndroid

  const latest = value?.tracks[0]
  const albumArt = latest?.albumRef?.id
    ? `/api/v1/library/albums/${encodeURIComponent(latest.albumRef.id)}/art` : undefined
  const artwork = (placeholder?: ReactNode) => <Cover src={latest?.artUrl}
    fallback={albumArt ? <Cover src={albumArt} fallback={placeholder} /> : placeholder} />

  async function shuffleAll() {
    if (starting) return
    setStarting(true)
    try {
      const tracks: Track[] = []
      let total = 0
      do {
        const page = await api.library('', 240, tracks.length)
        if (!page.tracks.length) break
        tracks.push(...page.tracks)
        total = page.total
      } while (tracks.length < total)
      if (tracks.length) await player.start(tracks, Math.floor(Math.random() * tracks.length), { mode: 'shuffle' })
    } catch (cause) {
      notify(errorText(cause, '暂时无法开始播放'))
    } finally {
      setStarting(false)
    }
  }

  return (
    <div className={`home-page${compact ? ' home-page-compact' : ' home-page-wide'}${isAndroid ? ' home-page-android' : ''}`}>
      {fullArtwork && <div className="home-ambience" aria-hidden="true">{artwork(<></>)}</div>}
      <section className="overtone-hero">
        <div className="overtone-hero-copy">
          <Link className="overtone-welcome" to="/me" aria-label={`打开 ${user.username} 的个人资料`} title={user.username}>
            <Cover src={user.avatarUrl} className="overtone-welcome-avatar artist-avatar" />
            <span className="overtone-welcome-name">哈喽，<strong>{user.username}</strong></span>
            <ChevronRight size={15} aria-hidden="true" />
          </Link>
          <h1>随机听点什么</h1>
          {fullArtwork && <HomeLibraryStats />}
          <button type="button" className="primary-button shuffle-all" onClick={() => void shuffleAll()} disabled={starting || !value?.total}>
            {starting ? <><LoaderCircle className="spin" size={20} aria-hidden="true" />正在准备播放</> : <><Shuffle size={20} aria-hidden="true" />随机播放全部</>}
          </button>
        </div>
        {(fullArtwork || latest) && <div className={`overtone-hero-art${fullArtwork ? ' home-vinyl' : ''}`} aria-hidden="true">
          {artwork(fullArtwork ? undefined : <></>)}
        </div>}
      </section>
      <div className={`home-feeds${desktop ? ' home-feeds-windows' : ' home-feeds-web'}`}>
        <HomeTracks compact={compact} title="最近添加" path="/recent" model={recent} empty="曲库中还没有歌曲" />
        <HomeTracks compact={compact} title="最近播放" path="/history" model={history} empty="还没有播放记录" />
      </div>
    </div>
  )
}

export function RecentPage() {
  const { page, setPage } = usePageParameters()
  const load = useCallback(() => api.recent(PAGE_SIZE, (page - 1) * PAGE_SIZE), [page])
  const result = useLoad(load, LIBRARY_REFRESH)
  return <section className="collection-page"><header className="page-heading"><h1>最近添加</h1></header>
    <TrackResults {...result} tracks={result.value?.tracks} numberOffset={(page - 1) * PAGE_SIZE} empty="曲库中还没有歌曲" />
    {result.value && <PageNav page={page} total={result.value.total} size={PAGE_SIZE} setPage={setPage} />}
  </section>
}

export function SearchForm({ query, submit, placeholder, inputId, inlineSubmit = false }: {
  query: string; submit: (query: string) => void; placeholder: string; inputId?: string; inlineSubmit?: boolean
}) {
  const input = <input id={inputId} name="q" type="search" defaultValue={query} maxLength={150} aria-label="搜索关键词" placeholder={placeholder} />
  return (
    <form className="search-form" role="search" onSubmit={event => {
      event.preventDefault()
      submit(String(new FormData(event.currentTarget).get('q') ?? '').trim())
    }}>
      {inlineSubmit ? (
        <div className="search-field search-field-with-submit">
          {input}
          <button type="submit" className="search-submit" aria-label="搜索"><Search size={20} aria-hidden="true" /></button>
        </div>
      ) : (
        <>
          <label className="search-field"><Search size={20} aria-hidden="true" />{input}</label>
          <button type="submit" className="secondary-button">搜索</button>
        </>
      )}
    </form>
  )
}

export function PageNav({ page, total, size, setPage, label = '搜索分页' }: {
  page: number; total: number; size: number; setPage: (page: number) => void; label?: string
}) {
  const pages = Math.ceil(total / size)
  if (pages <= 1) return null
  return (
    <nav aria-label={label} className="pagination">
      <IconButton label="上一页" onClick={() => setPage(page - 1)} disabled={page <= 1}><ChevronLeft size={20} /></IconButton>
      <span>第 {page} / {pages} 页</span>
      <IconButton label="下一页" onClick={() => setPage(page + 1)} disabled={page >= pages}><ChevronRight size={20} /></IconButton>
    </nav>
  )
}

export function OnlineRow({ track, catalogPosition, linkToSource = false, searchDownload }: {
  track: Track; catalogPosition?: number; linkToSource?: boolean; searchDownload?: boolean
}) {
  const player = usePlayback()
  const collections = useCollections()
  const { job } = useDownload(track)
  const local = track.localTrack
  async function play() {
    try {
      const localId = local?.id ?? track.localTrackId ?? job?.trackId
      let playable = track
      if (localId) {
        try { playable = await api.track(localId) }
        catch (cause) { if (!(cause instanceof ApiError) || cause.status !== 404) throw cause }
      }
      await player.playTrack([playable], 0)
    } catch (cause) { collections.notify(errorText(cause, '这首歌曲暂时无法播放')) }
  }
  const current = local ? player.track?.id === local.id && !player.track.source
    : player.track?.id === track.id && player.track.source === track.source
  const favorite = local ? <FavoriteButton active={collections.favorite(local)} onClick={() => collections.toggleFavorite(local)} />
    : <OnlineFavoriteButton track={track} />
  return <LibraryTrackRow editTarget={local} track={local ?? track} onlineBadge={!local} catalogPosition={catalogPosition}
    onlineSource={!local && linkToSource ? track.source : undefined} current={current}
    pending={player.pending} leadingAction={favorite} deviceTrackId={job?.status === 'downloaded' ? job.trackId : undefined}
    onPlay={() => void play()} downloadAction={searchDownload ? <SearchDownloadButton track={track} /> : !local && <DownloadButton track={track} />} />
}

const SEARCH_SONGS_PER_PAGE = 10
const SEARCH_LOCAL_ENTITIES_PER_PAGE = 6

const searchKinds = [
  { id: 'songs', name: '歌曲' }, { id: 'artists', name: '歌手' }, { id: 'albums', name: '专辑' },
]

function SearchChoice({ label, value, options, change }: {
  label: string; value?: string; options: { id: string; name: string }[]; change: (value: string) => void
}) {
  const details = useRef<HTMLDetailsElement>(null)
  const selection = options.find(option => option.id === value)?.name ?? label
  return <details className="search-choice" name="search-filters" ref={details} onKeyDown={event => {
    if (event.key === 'Escape' && details.current?.open) {
      details.current.open = false
      details.current.querySelector('summary')?.focus()
    }
  }}>
    <summary aria-label={label} title={selection}><span>{selection}</span><ChevronDown size={15} /></summary>
    <div className="search-options" role="group" aria-label={label}>
      {options.map(option => <button key={option.id} type="button" aria-pressed={value === option.id} onClick={() => {
        if (details.current) details.current.open = false
        details.current?.querySelector('summary')?.focus()
        change(option.id)
      }}>{option.name}</button>)}
      {!options.length && <span className="muted">无结果</span>}
    </div>
  </details>
}

function pageIndex(value: string | null) {
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1
}

type SearchScope = 'nas' | 'network'
const DESKTOP_SEARCH_MEDIA = '(min-width: 1024px)'

function useSearchColumns() {
  const [wide, setWide] = useState(() => !isAndroid && matchMedia(DESKTOP_SEARCH_MEDIA).matches)
  useEffect(() => {
    if (isAndroid) return
    const media = matchMedia(DESKTOP_SEARCH_MEDIA)
    const sync = () => setWide(media.matches)
    media.addEventListener('change', sync)
    sync()
    return () => media.removeEventListener('change', sync)
  }, [])
  return wide
}

function useSearchScopeSwipe(selectScope: (scope: SearchScope) => void): HTMLAttributes<HTMLDivElement> {
  const swipe = useRef<{ pointer: number; x: number; y: number; start: number; horizontal: boolean } | undefined>(undefined)
  const suppressClick = useRef(false)
  if (!isAndroid) return {}

  return {
    onPointerDown(event) {
      swipe.current = undefined
      suppressClick.current = false
      if (event.pointerType !== 'touch' || !event.isPrimary || !(event.target instanceof Element)) return
      if (event.clientX <= 22 || event.clientX >= window.innerWidth - 22) return
      if (event.target.closest('button:not([data-row-play]), a, input, select, textarea, summary, [contenteditable], [data-row-action]')) return
      swipe.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, start: event.timeStamp, horizontal: false }
    },
    onPointerMove(event) {
      const gesture = swipe.current
      if (!gesture || gesture.pointer !== event.pointerId || gesture.horizontal) return
      const dx = Math.abs(event.clientX - gesture.x)
      const dy = Math.abs(event.clientY - gesture.y)
      if (event.timeStamp - gesture.start >= 450 || (dy >= 12 && dy >= dx)) swipe.current = undefined
      else if (dx >= 16 && dx >= dy * 1.5) gesture.horizontal = true
    },
    onPointerUp(event) {
      const gesture = swipe.current
      if (!gesture || gesture.pointer !== event.pointerId) return
      swipe.current = undefined
      if (!gesture.horizontal || document.querySelector('dialog[open]')) return
      const dx = event.clientX - gesture.x
      const dy = event.clientY - gesture.y
      if (Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.5) return
      suppressClick.current = true
      selectScope(dx < 0 ? 'network' : 'nas')
    },
    onPointerCancel() { swipe.current = undefined },
    onContextMenuCapture() { swipe.current = undefined },
    onClickCapture(event) {
      if (!suppressClick.current || !event.detail) return
      suppressClick.current = false
      event.preventDefault()
      event.stopPropagation()
    },
  }
}

export function SearchPage() {
  const [params, setParams] = useSearchParams()
  const columns = useSearchColumns()
  const query = params.get('q') ?? ''
  const selected = params.get('category')
  const category: SearchCategory = selected === 'artists' || selected === 'albums' ? selected : 'songs'
  const scope = params.get('scope') === 'network' ? 'network' : 'nas'
  const localPage = pageIndex(params.get('lp'))
  const localEntityPage = pageIndex(params.get('lep'))
  const remotePage = pageIndex(params.get('page'))
  const netPageSize = category === 'songs' ? SEARCH_SONGS_PER_PAGE : 30
  const unit = category === 'songs' ? '首' : category === 'albums' ? '张' : '位'
  const sources = useResource(api.sources, true, false)
  const options = sources.value?.sources ?? []
  const selectedSource = params.get('source')
  const source = options.find(option => option.id === selectedSource)?.id ?? options[0]?.id
  const loadLocal = useCallback(() => api.library(query, SEARCH_SONGS_PER_PAGE, (localPage - 1) * SEARCH_SONGS_PER_PAGE), [localPage, query])
  const local = useResource(loadLocal, Boolean(query))
  const loadLocalEntities = useCallback(() => api.entities(category === 'artists' ? 'artists' : 'albums', query, 'name', false,
    SEARCH_LOCAL_ENTITIES_PER_PAGE, (localEntityPage - 1) * SEARCH_LOCAL_ENTITIES_PER_PAGE), [category, query, localEntityPage])
  const localEntities = useResource(loadLocalEntities, Boolean(query) && category !== 'songs')
  const loadOnline = useCallback(async () => {
    if (category === 'songs') {
      const result = await api.search(query, source!, remotePage, SEARCH_SONGS_PER_PAGE)
      return { tracks: result.tracks, items: [] as MusicEntity[], total: result.total }
    }
    const result = await api.searchEntities(query, source!, remotePage, category)
    return { items: result.items, tracks: [] as Track[], total: result.total }
  }, [category, remotePage, query, source])
  const net = useResource(loadOnline, Boolean(query && source))
  useEffect(() => {
    const next = new URLSearchParams(params)
    next.delete('tab')
    sessionStorage.setItem('mymusic:search', next.size ? '?' + next : '')
  }, [params])
  function update(key: string, value: string) {
    setParams(previous => {
      const next = new URLSearchParams(previous)
      next.delete('tab')
      if (value) next.set(key, value)
      else next.delete(key)
      if (key === 'q' || key === 'category' || key === 'source') next.delete('page')
      if (key === 'q' || key === 'category') next.delete('lep')
      if (key === 'q') next.delete('lp')
      return next
    })
  }

  const localTracks = local.value?.tracks ?? []
  const localItems = localEntities.value?.items ?? []
  const localEntityTitle = category === 'artists' ? 'NAS 歌手' : 'NAS 专辑'
  const localEntityCount = localEntities.value?.total
  const netTracks = net.value?.tracks ?? []
  const netItems = net.value?.items ?? []
  const scopes = [
    { id: 'nas', label: 'NAS', name: 'NAS 资源', count: category === 'songs' ? local.value?.total : localEntities.value?.total },
    { id: 'network', label: '网络', name: '网络资源', count: net.value?.total },
  ] as const
  const selectScope = (id: SearchScope) => {
    if (id !== scope) update('scope', id === 'network' ? id : '')
  }
  const swipe = useSearchScopeSwipe(selectScope)
  const sourceControl = options.length > 0 && <SearchChoice label="音乐源" value={source} options={options}
    change={value => { if (value !== source) update('source', value) }} />
  return <section className="collection-page search-page">
    <header className="page-heading"><h1>搜索</h1></header>
    <div className="unified-search">
      <SearchForm key={query} query={query} submit={q => update('q', q)} placeholder="搜索歌曲、歌手或专辑" inputId="global-search" inlineSubmit />
    </div>
    <div className="search-kinds" role="group" aria-label="搜索类别">
      {searchKinds.map(kind => <button key={kind.id} type="button" aria-pressed={kind.id === category}
        onClick={() => { if (kind.id !== category) update('category', kind.id === 'songs' ? '' : kind.id) }}>{kind.name}</button>)}
    </div>
    {!columns && <div className="search-result-toolbar">
      <div className="search-scopes" role="tablist" aria-label="搜索结果范围"
        onKeyDown={event => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
          event.preventDefault()
          const next = event.key === 'Home' ? 'nas' : event.key === 'End' ? 'network' : scope === 'nas' ? 'network' : 'nas'
          event.currentTarget.querySelector<HTMLButtonElement>(`#search-tab-${next}`)?.focus()
          selectScope(next)
        }}>
        {scopes.map(item => <button key={item.id} type="button" role="tab" id={`search-tab-${item.id}`}
          aria-label={item.count === undefined ? item.name : `${item.name} ${item.count} ${unit}`}
          aria-selected={scope === item.id} aria-controls={`search-panel-${item.id}`} tabIndex={scope === item.id ? 0 : -1}
          onClick={() => selectScope(item.id)}>
          {isAndroid ? item.name : item.label}{item.count !== undefined && <span>{item.count}</span>}
        </button>)}
      </div>
      {scope === 'network' && sourceControl}
    </div>}
    <div className={`search-results${columns ? ' search-results-dual' : ''}`} {...swipe}>
      <div id="search-panel-nas" role={columns ? undefined : 'tabpanel'} aria-labelledby={columns ? undefined : 'search-tab-nas'} hidden={!columns && scope !== 'nas'}>
        {columns && <header className="search-column-heading"><h2>NAS 资源</h2>
          {scopes[0].count !== undefined && <span>{scopes[0].count} {unit}</span>}
        </header>}
        <ResourceSection compact count={(local.value?.total ?? 0) + (localEntities.value?.total ?? 0)} unit={unit}
          loading={local.loading || localEntities.loading} error={local.error} retry={local.retry}>
          {category !== 'songs' && (localItems.length > 0 || !!localEntities.error) &&
            <section className="search-local-entities" aria-label={localEntityTitle}>
              <h3>{localEntityTitle}</h3>
              {!!localEntities.error && <ErrorState message={errorText(localEntities.error, `无法载入${localEntityTitle}`)} retry={localEntities.retry} />}
              {localItems.length > 0 && <EntityGrid items={localItems} kind={category}
                offset={(localEntityPage - 1) * SEARCH_LOCAL_ENTITIES_PER_PAGE} view="list" />}
              {localEntityCount !== undefined && <PageNav page={localEntityPage} total={localEntityCount} size={SEARCH_LOCAL_ENTITIES_PER_PAGE}
                label={`${localEntityTitle}分页`} setPage={value => update('lep', value > 1 ? String(value) : '')} />}
            </section>}
          {category !== 'songs' && localTracks.length > 0 && <h3>相关歌曲</h3>}
          {localTracks.length > 0 && <TrackList items={localTracks} searchDownload numberOffset={(localPage - 1) * SEARCH_SONGS_PER_PAGE} />}
          {local.value && <PageNav page={localPage} total={local.value.total} size={SEARCH_SONGS_PER_PAGE}
            label="NAS 歌曲分页" setPage={value => update('lp', value > 1 ? String(value) : '')} />}
        </ResourceSection>
      </div>
      <div id="search-panel-network" role={columns ? undefined : 'tabpanel'} aria-labelledby={columns ? undefined : 'search-tab-network'} hidden={!columns && scope !== 'network'}>
        {columns && <header className="search-column-heading"><h2>网络资源</h2>
          {scopes[1].count !== undefined && <span>{scopes[1].count} {unit}</span>}
          {sourceControl}
        </header>}
        <ResourceSection compact network count={net.value?.total ?? 0} unit={unit}
          loading={Boolean(query) && (sources.loading || net.loading)}
          error={query ? sources.error ?? net.error : undefined} retry={sources.error ? sources.retry : net.retry}>
          {netTracks.length > 0 && <ul className="track-list">
            {netTracks.map((track, index) => <OnlineRow key={trackKey(track)} track={track} linkToSource searchDownload
              catalogPosition={(remotePage - 1) * netPageSize + index + 1} />)}
          </ul>}
          {category !== 'songs' && netItems.length > 0 && <EntityGrid items={netItems} kind={category} source={source} offset={(remotePage - 1) * 30} />}
          {net.value && <PageNav page={remotePage} total={net.value.total} size={netPageSize} label="网络资源分页" setPage={value => update('page', String(value))} />}
        </ResourceSection>
      </div>
    </div>
  </section>
}

function CollectionOwner({ user }: { user?: UserProfile }) {
  return user && <span className="collection-owner"><Cover src={user.avatarUrl} fallback={user.username.slice(0, 1)} /><span>{user.username}</span></span>
}

export function TracksPage({ title, kind, user }: { title: string; kind: 'favorites' | 'history'; user?: UserProfile }) {
  const { notify } = useCollections()
  const { params, page, setPage, update } = usePageParameters()
  const descending = params.get('direction') !== 'asc'
  const [starting, setStarting] = useState(false)
  const isFavorites = kind === 'favorites'
  const scrolling = isAndroid && isFavorites
  const [windowOffset, setWindowOffset] = useState(0)
  const offset = scrolling ? windowOffset : (page - 1) * PAGE_SIZE
  const load = useCallback(async () => {
    const result = isFavorites
      ? await api.favorites(scrolling ? PAGE_SIZE * 3 : PAGE_SIZE, offset, descending)
      : await api.history(PAGE_SIZE, offset)
    return { ...result, offset }
  }, [isFavorites, scrolling, offset, descending])
  const data = useLoad(load, isFavorites ? 0 : LIBRARY_REFRESH, isFavorites ? 'mymusic:favorites' : undefined, scrolling)
  const loadFavoriteCover = useCallback(async () => {
    if (!isFavorites) return null
    const { tracks } = await api.favorites(1, 0, false)
    return tracks[0]?.artUrl ?? null
  }, [isFavorites])
  const favoriteCover = useLoad(loadFavoriteCover, isFavorites ? LIBRARY_REFRESH : 0, 'mymusic:favorites')
  const playback = usePlayback()
  const total = data.value?.total
  const tracks = data.value?.tracks
  const renderedOffset = data.value?.offset ?? 0
  const loadError = data.error && <ErrorState message={data.error} retry={data.retry} />
  const virtual = scrolling ? {
    step: PAGE_SIZE, onOffset: setWindowOffset,
    feedback: loadError || (Math.abs(offset - renderedOffset) > PAGE_SIZE && <Loading />),
  } : undefined

  const lastPage = total === undefined ? undefined : Math.max(1, Math.ceil(total / PAGE_SIZE))
  useEffect(() => {
    if (lastPage === undefined) return
    if (scrolling) {
      if (windowOffset >= lastPage * PAGE_SIZE) setWindowOffset(Math.max(0, lastPage - 3) * PAGE_SIZE)
    } else if (page > lastPage) setPage(lastPage)
  }, [lastPage, page, scrolling, windowOffset, setPage])

  async function playFavorites() {
    setStarting(true)
    try {
      const batchSize = 250
      const first = await api.favorites(batchSize, 0, descending)
      const songs = [...first.tracks]
      while (songs.length < first.total) {
        const batch = await api.favorites(batchSize, songs.length, descending)
        if (!batch.tracks.length) break
        songs.push(...batch.tracks)
      }
      if (songs.length) await playback.start(songs, 0, { mode: 'sequential' })
    } catch (cause) { notify(errorText(cause, '暂时无法播放收藏')) }
    finally { setStarting(false) }
  }

  return <section className={`collection-page${isFavorites ? ' collection-detail' : ''}`}>
    {isFavorites ? <>
      <CollectionHero kind="favorites" title="收藏" artUrl={favoriteCover.value ?? undefined} subtitle={<CollectionOwner user={user} />} count={total ?? 0}
        onPlay={() => void playFavorites()} playDisabled={!total || starting}>
        <SortButton descending={descending} order="收藏时间" onSort={() => update({ direction: descending ? 'asc' : '' })} />
      </CollectionHero>
      {data.loading && <Loading />}
      {(!scrolling || !tracks?.length) && loadError}
      {tracks?.length ? <CollectionTracks items={tracks} numberOffset={renderedOffset} total={total} virtual={virtual}
        descendingTotal={descending ? undefined : total} />
        : tracks && !data.error && <Empty title="还没有收藏歌曲" />}
    </> : <>
      <header className="page-heading"><h1>{title}</h1></header>
      <TrackResults {...data} tracks={tracks} numberOffset={offset} empty="还没有播放记录" />
    </>}
    {!scrolling && total !== undefined && <PageNav page={page} total={total} size={PAGE_SIZE} setPage={setPage} />}
  </section>
}

export function PlaylistsPage() {
  const collection = useCollections()
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const navigate = useNavigate()
  const [descending, setDescending] = useState(true)
  const [view, setView] = useState<CatalogView>('list')
  const playlists = useMemo(() => [...collection.playlists].sort((a, b) => {
    const order = (a.addedAt ?? '').localeCompare(b.addedAt ?? '')
    return descending ? -order : order
  }), [collection.playlists, descending])
  async function create(event: FormEvent) {
    event.preventDefault()
    if (!name.trim() || busy) return
    setBusy(true)
    setError('')
    try {
      const playlist = await collection.createPlaylist(name)
      navigate(`/playlists/${encodeURIComponent(playlist.id)}`)
    } catch (cause) {
      setError(errorText(cause, '无法新建歌单'))
    } finally { setBusy(false) }
  }
  return (
    <section className="collection-page">
      <header className="page-heading"><h1>歌单</h1><div className="inline-actions">
        <DisplayControls descending={descending} onSort={() => setDescending(!descending)} order="歌单创建时间" view={view} onView={setView} />
        <IconButton label="新建歌单" onClick={() => setCreating(true)}><Plus size={20} /></IconButton>
      </div></header>
      {collection.loading && <Loading />}
      {collection.error && <ErrorState message={collection.error} retry={() => void collection.refresh()} />}
      {!collection.loading && !collection.error && !collection.playlists.length && <Empty title="还没有歌单" icon={<ListMusic size={25} />} />}
      <ul className={`playlist-index${view === 'grid' ? ' playlist-index-grid' : ''}`}>
        {playlists.map((playlist, index) => <li key={playlist.id}><Link className="setting-link" to={`/playlists/${encodeURIComponent(playlist.id)}`}>
          <span className="catalog-number">{catalogNumber(index, descending ? playlists.length : undefined)}</span>
          <Cover src={playlist.artUrl} fallback={<ListMusic size={22} />} />
          <span className="playlist-index-name"><strong>{playlist.name}</strong><small className="muted">{playlist.trackIds.length} 首歌曲</small></span>
          <ChevronRight size={18} />
        </Link></li>)}
      </ul>
      {creating && <Modal title="新建歌单" onClose={() => setCreating(false)}>
        <form className="inline-form" onSubmit={(event) => void create(event)}><input autoFocus aria-label="歌单名称" required maxLength={80} value={name} onChange={(event) => setName(event.target.value)} /><button type="submit" className="primary-button" disabled={busy || !name.trim()}>创建</button></form>
        {error && <ErrorState message={error} />}
      </Modal>}
    </section>
  )
}

export function PlaylistPage({ user }: { user?: UserProfile }) {
  const { id = '' } = useParams()
  const collection = useCollections()
  const load = useCallback(() => api.playlist(id), [id])
  const { value, loading, error, retry } = useLoad(load)
  const [removeTrack, setRemoveTrack] = useState<Track>()
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const trigger = useRef<HTMLButtonElement | null>(null)
  const headingScope = useRef<HTMLElement>(null)
  const refocusAfterRemove = useRef<typeof value>(undefined)
  const playback = usePlayback()
  const shown = useMemo(() => {
    const times = value?.trackAddedAt ?? {}
    return [...(value?.tracks ?? [])].sort((a, b) => (times[b.id] ?? '').localeCompare(times[a.id] ?? ''))
  }, [value])

  useEffect(() => {
    if (!refocusAfterRemove.current || value === refocusAfterRemove.current || removeTrack || loading) return
    const frame = requestAnimationFrame(() => {
      refocusAfterRemove.current = undefined
      if (!document.querySelector('dialog[open]')) {
        const heading = headingScope.current?.querySelector<HTMLHeadingElement>('h1')
        if (heading) {
          heading.tabIndex = -1
          heading.focus({ preventScroll: true })
        }
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [removeTrack, loading, value])

  function closeRemoval() {
    if (busy) return
    setRemoveTrack(undefined)
    setActionError('')
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }))
  }

  async function remove() {
    if (!value || !removeTrack || busy) return
    setBusy(true)
    setActionError('')
    try {
      const previous = value.trackIds
      // Membership-only update. Keep unavailable tracks and the stored order of all others.
      await api.orderPlaylistTracks(id, previous.filter(trackId => trackId !== removeTrack.id), previous)
      void collection.refresh()
      refocusAfterRemove.current = value
      retry()
      setRemoveTrack(undefined)
      collection.notify('已从歌单移除')
    } catch (cause) {
      setActionError(errorText(cause, '暂时无法更新歌单'))
      if (cause instanceof ApiError && cause.status === 409) retry()
    } finally { setBusy(false) }
  }

  return <section className="collection-page collection-detail collection-owned" ref={headingScope}>
    <CollectionHero kind="playlist" title={value?.name ?? '歌单'} artUrl={value?.artUrl}
      subtitle={<CollectionOwner user={user} />} count={value?.trackIds.length ?? 0} playDisabled={!shown.length}
      onPlay={() => void playback.start(shown, 0)}>
      {value && <PlaylistManagement playlist={value} onChanged={retry} />}
    </CollectionHero>
    {loading && <Loading />}
    {error && <ErrorState message={error} retry={retry} />}
    {value?.tracks && !shown.length && <Empty title="歌单里还没有歌曲" icon={<ListMusic size={25} />} />}
    {!!shown.length && <CollectionTracks items={shown} onRemove={(track, source) => {
      trigger.current = source
      setActionError('')
      setRemoveTrack(track)
    }} />}
    {removeTrack && <Modal title="从歌单移除" className="collection-confirm" hideClose onClose={closeRemoval}>
      <p className="modal-subtitle">移除「{removeTrack.title}」？</p>
      {actionError && <ErrorState message={actionError} />}
      <div className="collection-dialog-actions">
        <button type="button" className="secondary-button" disabled={busy} autoFocus onClick={closeRemoval}>取消</button>
        <button type="button" className="collection-delete-button" disabled={busy} onClick={() => void remove()}>确认移除</button>
      </div>
    </Modal>}
  </section>
}

const CACHE_LIMIT_OPTIONS = [2, 5, 10, 20] as const
const GB = 1024 ** 3
const storageNumber = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

function storageSize(bytes: number) {
  return bytes < GB ? formatMegabytes(bytes) : `${storageNumber.format(bytes / GB)} GB`
}

export function OfflinePage({ summary = false }: { summary?: boolean }) {
  const { value, error, loading, retry } = useLoad(loadOffline, 0, 'overtone:offline-changed')
  const [panel, setPanel] = useState<'limit' | 'clear'>()
  const [deletion, setDeletion] = useState<{ track: Track; trigger: HTMLElement }>()
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const refresh = () => window.dispatchEvent(new Event('overtone:offline-changed'))
    if (desktop) return desktop.onOfflineChanged(refresh)
    const listener = native.addListener('offlineChanged', refresh)
    return () => { void listener.then((handle) => handle.remove()).catch(() => undefined) }
  }, [])

  function open(next: 'limit' | 'clear') {
    setActionError('')
    setPanel(next)
  }

  async function update(task: () => Promise<void>, fallback: string) {
    if (busy) return
    setBusy(true)
    setActionError('')
    try {
      await task()
      retry()
      setPanel(undefined)
    } catch (cause) {
      setActionError(errorText(cause, fallback))
    } finally {
      setBusy(false)
    }
  }

  const bridge = desktop
  const [playlistId, setPlaylistId] = useState('')
  const player = usePlayback()
  const { notify } = useCollections()
  const selected = value?.playlists.find(p => p.id === playlistId)
  const tracks = value?.tracks ?? []
  const byId = new Map(tracks.map(track => [track.id, track]))
  const shown = selected ? selected.trackIds.flatMap(id => byId.get(id) ?? []) : tracks
  const pinned = new Set(value?.pinnedIds)
  const removable = [...tracks, ...(value?.pending ?? [])].filter(track => pinned.has(track.id))

  function closeDeletion() {
    if (!deletion || busy) return
    setDeletion(undefined)
    requestAnimationFrame(() => (deletion.trigger.isConnected ? deletion.trigger : heading.current)?.focus({ preventScroll: true }))
  }

  async function deleteOfflineTrack() {
    if (!deletion || busy) return
    setBusy(true)
    setActionError('')
    try {
      await native.removeOffline({ trackId: deletion.track.id })
      setDeletion(undefined)
      window.dispatchEvent(new Event('overtone:offline-changed'))
      requestAnimationFrame(() => heading.current?.focus({ preventScroll: true }))
      notify('已删除离线歌曲')
    } catch (cause) {
      setActionError(errorText(cause, '无法删除离线歌曲'))
    } finally {
      setBusy(false)
    }
  }

  return <section className={summary ? 'overtone-cache-summary' : 'collection-page'}>
    {summary ? <h2>{desktop ? '本地存储' : '缓存占用'}</h2> : <header className="page-heading"><h1 ref={heading} tabIndex={-1}>{deviceLibraryName}</h1></header>}
    {value && <div className="offline-cache">
      <div className="cache-usage">
        <div><strong>已用 {storageSize(value.usedBytes)}</strong><span className="muted">{tracks.length} 首{desktop ? '本地' : '离线'}歌曲</span></div>
        <span>上限 {value.limitGb} GB</span>
      </div>
      <progress className="cache-meter" aria-label="离线缓存用量" value={Math.min(value.usedBytes, value.limitBytes)} max={value.limitBytes} />
      {bridge && !summary && value.storagePath && <div className="cache-directory">
        <div><span>本地音乐位置</span><code>{value.storagePath}</code></div>
        <button type="button" className="secondary-button" disabled={busy}
          onClick={() => void update(() => bridge.openLocalFolder(), '无法打开本地音乐文件夹')}>
          <FolderOpen size={17} aria-hidden="true" />打开文件夹
        </button>
      </div>}
      {!desktop && value.usedBytes > value.limitBytes && <small className="muted">正在离线播放的歌曲会在播放结束或切歌后释放。</small>}
      <button type="button" className="setting-link" onClick={() => open('limit')}>
        <span>缓存上限</span><span className="muted">{value.limitGb} GB</span><ChevronRight size={18} />
      </button>
      <button type="button" className="setting-link cache-clear" disabled={!value.usedBytes && !value.pending.length && !value.playlists.length} onClick={() => open('clear')}>
        <Trash2 size={18} /><span>一键清空离线缓存</span><ChevronRight size={18} />
      </button>
    </div>}
    {loading && <Loading />}
    {error && <ErrorState message={error} retry={retry} />}
    {!summary && value && !tracks.length && <Empty title={desktop ? '还没有本地歌曲' : '还没有离线歌曲'} icon={<DeviceLibraryIcon size={23} />}>
      在歌曲选项中选择「下载至本设备」。自然播完的 NAS 歌曲也会自动缓存。
    </Empty>}
    {bridge && !summary && value && <>
      {!!value.playlists.length && <div className="offline-cache">
        <label>本地歌单 <select aria-label="本地歌单" value={selected?.id ?? ''} onChange={event => setPlaylistId(event.target.value)}>
          <option value="">全部歌曲</option>{value.playlists.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
        </select></label>
        {selected && <div className="inline-actions"><span>{shown.length} / {selected.trackIds.length} 首已保存</span>
          <button className="secondary-button" disabled={busy} onClick={() => void update(() => bridge.removePlaylist(selected.id), '无法取消保存本地歌单')}>取消保存此歌单</button></div>}
      </div>}
      {!!value.pending.length && <details open><summary>等待保存 · {value.pending.length} 首</summary>
        {value.pending.map(t => <p key={t.id} className="offline-download" aria-busy={!t.error || undefined}>
          {!t.error && <DownloadSpinner size={17} />}
          {t.title} · {t.error || (storageSize(t.received) + ' / ' + storageSize(t.total))}
        </p>)}
        <button className="secondary-button" disabled={busy} onClick={() => void update(() => bridge.syncPlaylists(), '暂时无法重试')}>重试保存</button></details>}
      {!!removable.length && <details><summary>管理手动保存 · {removable.length} 首</summary>
        {removable.map(t => <div className="setting-link" key={t.id}><span>{t.title}</span>
          <button className="text-button" disabled={busy} onClick={() => void update(() => bridge.removeTrack(t.id), '无法移除歌曲')}>取消单曲保存</button></div>)}</details>}
      {actionError && !panel && <ErrorState message={actionError} />}
    </>}
    {!summary && !!shown.length && <TrackList items={shown} offline onDeleteOffline={isAndroid ? (track, trigger) => {
      setActionError('')
      setDeletion({ track, trigger })
    } : undefined} />}
    {deletion && <Modal title="删除离线歌曲" className="collection-confirm" hideClose onClose={closeDeletion}>
      <p className="modal-subtitle">从此设备移除《{deletion.track.title}》的离线文件？如果这首歌正在离线播放，播放将停止。</p>
      {actionError && <ErrorState message={actionError} />}
      <div className="collection-dialog-actions">
        <button type="button" className="secondary-button" autoFocus disabled={busy} onClick={closeDeletion}>取消</button>
        <button type="button" className="collection-delete-button" disabled={busy} onClick={() => void deleteOfflineTrack()}>确认删除</button>
      </div>
    </Modal>}
    {panel === 'limit' && <Modal title="缓存上限" className="bottom-sheet" onClose={() => { if (!busy) setPanel(undefined) }}>
      <p className="modal-subtitle">调低上限时，较久未播放的歌曲会优先移出离线缓存。</p>
      {actionError && <ErrorState message={actionError} />}
      <div className="menu-actions cache-limit-options">
        {CACHE_LIMIT_OPTIONS.map(gigabytes => <button key={gigabytes} type="button" aria-pressed={value?.limitGb === gigabytes}
          disabled={busy} onClick={() => {
            if (value?.limitGb === gigabytes) setPanel(undefined)
            else void update(() => desktop ? desktop.setOfflineLimit(gigabytes) : native.setOfflineLimit({ gigabytes }), '无法设置缓存上限')
          }}>{gigabytes} GB {value?.limitGb === gigabytes && <small>当前上限</small>}</button>)}
      </div>
    </Modal>}
    {panel === 'clear' && <Modal title="清空离线缓存" onClose={() => { if (!busy) setPanel(undefined) }}>
      <p className="modal-subtitle">{desktop ? '清除这台电脑上的本地歌曲及已保存的本地歌单' : '清除这台设备上的离线歌曲'}{value?.playingOffline ? '，并停止当前离线播放' : ''}？</p>
      {actionError && <ErrorState message={actionError} />}
      <div className="inline-actions">
        <button type="button" className="secondary-button" disabled={busy} onClick={() => setPanel(undefined)}>取消</button>
        <button type="button" className="secondary-button danger" disabled={busy} onClick={() => void update(async () => {
          if (desktop) { if (value?.playingOffline) player.stop(); await desktop.clearOffline() }
          else await native.clearOffline()
        }, '无法清空离线缓存')}>确认清空</button>
      </div>
    </Modal>}
  </section>
}

async function loadOffline(): Promise<OfflineLibrary> {
  if (desktop) return desktop.listOffline()
  const state = await native.listOffline()
  return { ...state, tracks: state.tracks.map(fromOfflineTrack), pending: [], pinnedIds: [], playlists: [] }
}

function ManageUsers({ close }: { close: () => void }) {
  const data = useLoad(api.users)
  const [username, setUsername] = useState('')
  const [selected, setSelected] = useState<import('./model').UserProfile>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function submit(event: FormEvent) {
    event.preventDefault()
    await run(async () => { await api.createUser(username); setUsername('') })
  }
  async function run(action: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError('')
    try { await action(); data.retry() }
    catch (cause) { setError(errorText(cause, '无法更新用户')) }
    finally { setBusy(false) }
  }
  return <Modal title="管理用户" onClose={close}>
    <form className="inline-form" onSubmit={event => void submit(event)}>
      <input aria-label="新用户名" maxLength={40} required value={username} onChange={event => setUsername(event.target.value)} />
      <button className="primary-button" disabled={busy || !username.trim()}>新增</button>
    </form>
    {data.error && <ErrorState message={data.error} retry={data.retry} />}
    {error && <ErrorState message={error} />}
    <ul className="chooser-list">
      {data.value?.users.map(user => <li key={user.id} className="setting-link">
        <span>{user.username}</span>
        {user.role === 'member' && <button type="button" className="text-button" onClick={() => setSelected(user)}>删除</button>}
      </li>)}
    </ul>
    {selected && <Modal title="删除用户" onClose={() => setSelected(undefined)}>
      <p>删除 {selected.username} 的账号、收藏、歌单及播放记录？</p>
      <button type="button" className="secondary-button danger" disabled={busy} onClick={() => void run(async () => {
        await api.deleteUser(selected.id)
        setSelected(undefined)
      })}>确认删除</button>
    </Modal>}
  </Modal>
}

export function MyPage({ user, offline, onProfile, signOut, androidUpdate }: {
  user: UserProfile
  offline?: boolean
  onProfile: (user: UserProfile) => void
  signOut: () => void
  androidUpdate: AndroidUpdate
}) {
  const [managingUsers, setManagingUsers] = useState(false)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [avatarFile, setAvatarFile] = useState<File>()
  const avatarInput = useRef<HTMLInputElement>(null)
  const player = usePlayback()

  async function saveAvatar(encoded: string) {
    if (busy || offline) return
    setBusy(true)
    setError('')
    setStatus('')
    try {
      const { user: profile } = await api.editProfile({ avatar: encoded })
      onProfile(profile)
      setStatus('头像已更新')
    } finally { setBusy(false) }
  }

  async function logout() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await api.logout()
    } catch (cause) {
      if (desktop) await desktop.signOut()
      else if (!isAndroid || (await native.getSessionState().catch(() => ({ hasSession: true }))).hasSession) {
        setError(errorText(cause, '暂时无法退出登录'))
        return
      }
    } finally { setBusy(false) }
    player.stop()
    signOut()
  }

  return (
    <section className="collection-page settings-page">
      <header className="page-heading"><h1>我的</h1></header>
      <div className="overtone-profile">
        {offline ? <Cover src={user.avatarUrl} className="artist-avatar" /> : <div className="overtone-avatar-controls">
          <button type="button" className="overtone-avatar-edit" aria-label="更换头像" title="更换头像" disabled={busy} onClick={() => avatarInput.current?.click()}>
            <Cover src={user.avatarUrl} className="artist-avatar" />
            <span className="overtone-avatar-plus" aria-hidden="true"><Plus size={14} /></span>
          </button>
          <input ref={avatarInput} hidden type="file" accept="image/jpeg,image/png,image/webp" onChange={event => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) { setError(''); setStatus(''); setAvatarFile(file) }
          }} />
        </div>}
        <div><strong>{user.username}</strong><small className="muted">{user.role === 'admin' ? '管理员' : '成员'}</small></div>
        <button className="secondary-button" type="button" disabled={busy} onClick={() => void logout()}>切换账户</button>
      </div>
      <div className="setting-list">
        {!offline && <>
          <Link className="setting-link" to="/library"><span>曲库</span></Link>
          {user.role === 'admin' && <Link className="setting-link" to="/downloads"><span>NAS 下载</span></Link>}
          <Link className="setting-link" to="/history"><span>播放记录</span></Link>
        </>}
        {(isAndroid || desktop) && <Link className="setting-link" to="/offline"><span>{deviceLibraryName}</span></Link>}
        {!offline && user.role === 'admin' && <>
          <button className="setting-link" type="button" onClick={() => setManagingUsers(true)}><span>管理用户</span></button>
          <Link className="setting-link" to="/me/login-activity"><span>登录记录</span></Link>
        </>}
      </div>
      {status && <p className="page-meta" role="status">{status}</p>}
      {error && <ErrorState message={error} />}
      {(isAndroid || desktop) && <section className="update-panel" aria-label="应用更新">
        <div className="section-heading"><h2>应用更新</h2>
          <button className="secondary-button" type="button" disabled={offline || androidUpdate.checking || androidUpdate.installing} onClick={androidUpdate.check}>检查更新</button>
        </div>
        <p className="muted">已安装版本 {androidUpdate.installed?.versionName ?? '—'} · 发布版本 {androidUpdate.release?.versionName ?? '—'}</p>
        <p role="status">{offline ? '设备离线，联网后可以检查更新' : androidUpdate.message}</p>
        {androidUpdate.error && !offline && <ErrorState message={androidUpdate.error} />}
        {!offline && androidUpdate.available && <>
          {androidUpdate.release?.notes && <p className="muted">{androidUpdate.release.notes}</p>}
          <button className="primary-button update-install" type="button" aria-busy={androidUpdate.installing || undefined}
            disabled={androidUpdate.installing} onClick={androidUpdate.install}>
            {androidUpdate.installing ? <>正在下载更新<DownloadSpinner size={18} /></> : <>安装更新<Download size={18} aria-hidden="true" /></>}
          </button>
        </>}
      </section>}
      {(isAndroid || desktop) && <OfflinePage summary />}
      {!isAndroid && <p className="muted misans-credit">界面字体 MiSans，由小米提供。</p>}
      {avatarFile && <AvatarCrop file={avatarFile} save={saveAvatar} close={() => setAvatarFile(undefined)} />}
      {managingUsers && <ManageUsers close={() => setManagingUsers(false)} />}
    </section>
  )
}
