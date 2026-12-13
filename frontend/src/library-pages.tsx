import { useCallback, useEffect, useId, useState, type FormEvent, type ReactNode } from 'react'
import { ChevronDown, ChevronRight, Download, Info, Pencil, Plus, RefreshCw, Shuffle } from 'lucide-react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { DetailArtwork } from './detail-artwork'
import { ApiError, api, errorText } from './api'
import { DisplayControls, SortButton, orderedItems, type CatalogView } from './catalog-display'
import { EntityGrid } from './entity-grid'
import { AlbumDownloadButton } from './downloads'
import { CollectionHero, CollectionMenu, CollectionTracks } from './collection-layout'
import { useCollections } from './collections'
import { EntityLink, entityPath } from './metadata-links'
import { formatMegabytes, formatTime, trackKey, type EntityHint, type EntityKind, type MusicEntity, type SearchCategory, type Track } from './model'
import { OnlineRow, PageNav, SearchForm, TrackList, useLoad, usePageParameters } from './pages'
import { isAndroid } from './platform'
import { usePlayback } from './player'
import { ResourceSection, useResource } from './resources'
import { LibraryTrackRow } from './track-tools'
import { Cover, Empty, ErrorState, FavoriteButton, IconButton, Loading, Modal, useContextGesture } from './ui'
import './local-entity.css'

const CARD_PAGE = 36
const TRACK_PAGE = 60
const ARTIST_PREVIEW = 5
const LIBRARY_TAB = 'mymusic:library-tab'
const LABEL = { artists: '歌手', albums: '专辑', songs: '歌曲' }
const LIBRARY_TABS: SearchCategory[] = ['artists', 'albums', 'songs']
const GIB = 1024 ** 3
const TIB = 1024 ** 4
const STORAGE_SIZE = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 })

function formatLibrarySize(bytes: number) {
  if (bytes >= TIB) return `${STORAGE_SIZE.format(bytes / TIB)} TB`
  if (bytes >= GIB) return `${STORAGE_SIZE.format(bytes / GIB)} GB`
  return formatMegabytes(bytes)
}

function dateSortLabel(descending: boolean) {
  return descending ? '入库时间降序，切换为升序' : '入库时间升序，切换为降序'
}

export function LibraryPage() {
  const { params, page, update, setPage } = usePageParameters()
  const [, setSearchParams] = useSearchParams()
  const savedTab = params.get('tab') ?? localStorage.getItem(LIBRARY_TAB)
  const tab = savedTab === 'albums' || savedTab === 'songs' ? savedTab : 'artists'
  const query = params.get('q') ?? ''
  const descending = params.get('direction') !== 'asc'
  const [display, setDisplay] = useState<CatalogView>()
  const view = display ?? (tab === 'songs' ? 'list' : 'grid')
  const pageSize = tab === 'songs' ? TRACK_PAGE : CARD_PAGE
  const load = useCallback(async () => {
    const offset = (page - 1) * pageSize
    if (tab === 'songs') {
      const result = await api.library(query, pageSize, offset, 'added', descending)
      return { tracks: result.tracks, total: result.total }
    }
    return api.entities(tab, query, 'added', descending, pageSize, offset)
  }, [tab, query, descending, pageSize, page])
  const result = useResource(load)
  const stats = useLoad(api.stats, 45_000)
  useEffect(() => {
    if (params.get('tab') !== tab) {
      const next = new URLSearchParams(params)
      next.set('tab', tab)
      setSearchParams(next, { replace: true })
    } else {
      localStorage.setItem(LIBRARY_TAB, tab)
    }
  }, [params, tab, setSearchParams])
  const items = result.value
  const descendingTotal = descending ? items?.total : undefined
  const counts = [
    ['歌曲', stats.value?.total?.toLocaleString('zh-CN')],
    ['专辑', stats.value?.albumCount?.toLocaleString('zh-CN')],
    ['歌手', stats.value?.artistCount?.toLocaleString('zh-CN')],
    ['存储占用', stats.value?.sizeBytes === undefined ? undefined : formatLibrarySize(stats.value.sizeBytes)],
  ]
  return <section className="collection-page music-library">
    <header className="page-heading">
      <h1>曲库</h1>
      <div className="inline-actions">
        <IconButton label="刷新曲库" onClick={() => { result.retry(); stats.retry() }}><RefreshCw size={19} /></IconButton>
        {isAndroid && <Link className="secondary-button" to="/offline">离线曲库<Download size={17} /></Link>}
      </div>
    </header>
    <dl className="overtone-library-stats" aria-label="曲库统计">
      {counts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}
    </dl>
    {stats.error && <ErrorState message="暂时无法读取曲库统计" retry={stats.retry} />}
    <div className="tabs" aria-label="曲库分类">
      {LIBRARY_TABS.map(item => <button key={item} aria-pressed={tab === item}
        onClick={() => update({ tab: item, sort: '' })}>{LABEL[item]}</button>)}
    </div>
    <div className="entity-toolbar">
      <SearchForm key={query} query={query} submit={q => update({ q })} placeholder={`搜索${LABEL[tab]}`} />
      <DisplayControls descending={descending} onSort={() => update({ direction: descending ? 'asc' : '' })} order="入库时间" sortLabel={dateSortLabel(descending)} view={view} onView={setDisplay} />
    </div>
    {result.loading && <Loading />}
    {!!result.error && <ErrorState message={errorText(result.error, '暂时无法读取曲库')} retry={result.retry} />}
    {items?.total === 0 && <Empty title={`未找到${LABEL[tab]}`} />}
    {items && 'tracks' in items && items.tracks.length > 0 && <TrackList items={items.tracks} numberOffset={(page - 1) * pageSize} descendingTotal={descendingTotal} view={view} />}
    {items && 'items' in items && tab !== 'songs' && items.items.length > 0 && <EntityGrid items={items.items} kind={tab} offset={(page - 1) * pageSize} descendingTotal={descendingTotal} view={view} />}
    {items && <PageNav page={page} total={items.total} size={pageSize} setPage={setPage} />}
  </section>
}

function EntityHeader({ entity, kind, source, sourceName, children, onEdit }: {
  entity: MusicEntity; kind: EntityKind; source?: string; sourceName?: string; children?: ReactNode; onEdit?: () => void
}) {
  const gesture = useContextGesture(onEdit ? target => { target.focus({ preventScroll: true }); onEdit() } : undefined)
  const added = entity.addedAt?.slice(0, 10)
  const metadata = [
    entity.year, added && `入库于 ${added}`, entity.trackCount !== undefined ? `${entity.trackCount} 首歌曲` : undefined,
    entity.albumCount !== undefined ? `${entity.albumCount} 张专辑` : undefined,
    entity.durationMs ? formatTime(entity.durationMs) : undefined,
  ].filter(Boolean).join(' · ')
  return <header className="entity-hero" tabIndex={onEdit ? 0 : undefined} {...gesture}>
    <Cover src={entity.artUrl} className={kind === 'artists' ? 'artist-avatar' : ''} />
    <div className="entity-hero-copy">
      <span className="muted">{source ? `${sourceName ?? source} · ${LABEL[kind]}` : `NAS · ${LABEL[kind]}`}</span>
      <h1>{entity.name}</h1>
      {entity.artist?.name && <EntityLink kind="artists" entity={entity.artist} onlineSource={source} />}
      {metadata && <p className="muted">{metadata}</p>}
      {entity.description && <p className="entity-description">{entity.description}</p>}
      {children && <div className="entity-actions">{children}</div>}
    </div>
  </header>
}

function EntityTabs({ albums, onChange }: { albums: boolean; onChange: (value: string) => void }) {
  return <div className="tabs" aria-label="歌手作品">
    <button aria-pressed={!albums} onClick={() => onChange('songs')}>歌曲</button>
    <button aria-pressed={albums} onClick={() => onChange('albums')}>专辑</button>
  </div>
}

function AlbumPlaylist({ album, close }: { album: MusicEntity; close: () => void }) {
  const { playlists, refresh, notify } = useCollections()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function add(id?: string) {
    setBusy(true)
    setError('')
    try {
      if (id) await api.addPlaylistAlbum(id, album.id)
      else await api.createPlaylist(name.trim(), undefined, album.id)
      await refresh()
      notify('已将专辑加入歌单')
      close()
    } catch (cause) {
      setError(errorText(cause, '暂时无法添加这张专辑'))
    } finally {
      setBusy(false)
    }
  }
  return <Modal title="添加专辑至歌单" className="centered-modal" onClose={close}>
    {error && <ErrorState message={error} />}
    <div className="menu-actions">{playlists.map(item => <button key={item.id} disabled={busy} onClick={() => void add(item.id)}>{item.name}</button>)}</div>
    <form className="inline-form" onSubmit={event => { event.preventDefault(); void add() }}>
      <input aria-label="新歌单名称" placeholder="新歌单名称" maxLength={80} value={name} onChange={event => setName(event.target.value)} />
      <button className="primary-button" disabled={busy || !name.trim()}>创建并添加</button>
    </form>
  </Modal>
}

function ArtistMerge({ entity, onMerge }: { entity: MusicEntity; onMerge: (target: MusicEntity) => Promise<void> }) {
  const [query, setQuery] = useState('')
  const load = useCallback(() => query ? api.entities('artists', query, 'name', false, 20) : Promise.resolve({ items: [], total: 0 }), [query])
  const result = useLoad(load)
  return <div className="entity-merge">
    <label>合并至另一位歌手<input value={query} maxLength={150} placeholder="输入目标歌手名称" onChange={event => setQuery(event.target.value)} /></label>
    {query && result.error && <ErrorState message={result.error} retry={result.retry} />}
    {query && result.value && <div className="menu-actions">{result.value.items.filter(item => item.id !== entity.id).map(item =>
      <button key={item.id} type="button" onClick={() => { if (window.confirm(`将「${entity.name}」合并至「${item.name}」？`)) void onMerge(item) }}>{item.name}</button>)}</div>}
  </div>
}

function EntityEditor({ entity, kind, close }: { entity: MusicEntity; kind: EntityKind; close: () => void }) {
  const navigate = useNavigate()
  const { notify } = useCollections()
  const [name, setName] = useState(entity.name)
  const [description, setDescription] = useState(entity.description ?? '')
  const [year, setYear] = useState(entity.year ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(task: () => Promise<MusicEntity>, merge = false) {
    setBusy(true)
    setError('')
    try {
      const updated = await task()
      window.dispatchEvent(new CustomEvent('mymusic:entity', { detail: { kind, previousId: entity.id, entity: updated } }))
      window.dispatchEvent(new Event('mymusic:track'))
      if (merge) navigate(entityPath(kind, updated.id), { replace: true })
      notify('已更新资料')
      close()
    } catch (cause) {
      setError(errorText(cause, '暂时无法更新资料'))
    } finally {
      setBusy(false)
    }
  }
  function save(event: FormEvent) {
    event.preventDefault()
    void run(async () => api.editEntity(kind, entity.id, { name: name.trim(), ...(kind === 'artists' ? { description } : year !== (entity.year ?? '') ? { year } : {}) }))
  }
  const imageName = kind === 'artists' ? '头像' : '封面'
  return <Modal title={`编辑${LABEL[kind]}资料`} className="centered-modal" onClose={close}>
    {error && <ErrorState message={error} />}
    <form className="entity-form" onSubmit={save}>
      <label>名称<input value={name} maxLength={250} onChange={event => setName(event.target.value)} required /></label>
      {kind === 'artists' && <label>简介<textarea value={description} maxLength={3000} onChange={event => setDescription(event.target.value)} /></label>}
      {kind === 'albums' && <label>发行年份<input value={year} inputMode="numeric" pattern="[12][0-9]{3}" maxLength={4} onChange={event => setYear(event.target.value)} /></label>}
      <div className="entity-actions">
        <button className="primary-button" disabled={busy || !name.trim()}>保存</button>
        <button className="secondary-button" type="button" disabled={busy} onClick={() => void run(() => api.matchEntityArt(kind, entity.id))}>重新匹配{imageName}</button>
      </div>
    </form>
    {kind === 'artists' && !busy && <ArtistMerge entity={entity} onMerge={target => run(() => api.mergeArtist(entity.id, target.id), true)} />}
  </Modal>
}

async function allTracks(kind: EntityKind, id: string, sort: string, descending: boolean) {
  const size = 250
  const first = await api.entityTracks(kind, id, size, 0, sort, descending)
  const remaining = Array.from({ length: Math.max(0, Math.ceil(first.total / size) - 1) }, (_, index) =>
    api.entityTracks(kind, id, size, (index + 1) * size, sort, descending))
  return [...first.tracks, ...(await Promise.all(remaining)).flatMap(page => page.tracks)]
}

function LocalEntity({ kind, id }: { kind: EntityKind; id: string }) {
  const { state } = useLocation()
  const { params, page, setPage, update } = usePageParameters()
  const hint = (state as { entityHint?: EntityHint } | null)?.entityHint
  const artist = kind === 'artists'
  const sort = artist ? 'added' : 'track'
  const direction = params.get('direction')
  const descending = direction === 'desc' || (artist && direction !== 'asc')
  const trackPage = artist ? 1 : page
  const [expanded, setExpanded] = useState(false)
  const [editor, setEditor] = useState(false)
  const [playlist, setPlaylist] = useState(false)
  const [starting, setStarting] = useState(false)
  const player = usePlayback()
  const { notify } = useCollections()
  const trackSection = useId()
  const albumsHeading = useId()

  const loadIdentity = useCallback(() => api.entity(kind, id), [kind, id])
  const loadTracks = useCallback(() => api.entityTracks(kind, id, TRACK_PAGE, (trackPage - 1) * TRACK_PAGE, sort, descending),
    [kind, id, trackPage, sort, descending])
  const loadAllTracks = useCallback(() => allTracks(kind, id, sort, descending), [kind, id, sort, descending])
  const loadAlbums = useCallback(() => api.entities('albums', '', 'added', descending, CARD_PAGE, (page - 1) * CARD_PAGE, id),
    [descending, page, id])
  const entity = useResource(loadIdentity)
  const tracks = useResource(loadTracks, Boolean(entity.value))
  const trackCount = tracks.value?.total ?? entity.value?.visibleTrackCount ?? entity.value?.trackCount ?? 0
  const firstPage = tracks.value?.tracks ?? []
  const complete = useResource(loadAllTracks, artist && expanded && !!tracks.value && trackCount > firstPage.length)
  const catalog = useResource(loadAlbums, artist && Boolean(entity.value))
  const missing = entity.error instanceof ApiError && entity.error.status === 404
  const summary = entity.value ?? { id, name: hint?.name || LABEL[kind], artUrl: hint?.artUrl, artist: hint?.artist }
  const canEdit = Boolean(entity.value)
  const editGesture = useContextGesture(artist && canEdit ? target => {
    target.focus({ preventScroll: true })
    setEditor(true)
  } : undefined)
  const visibleTracks = artist && !expanded ? firstPage.slice(0, ARTIST_PREVIEW) : complete.value ?? firstPage

  async function playAll(shuffle: boolean) {
    setStarting(true)
    try {
      const available = complete.value ?? (trackPage === 1 && tracks.value && firstPage.length === trackCount
        ? firstPage : await loadAllTracks())
      if (available.length) await player.start(available, shuffle ? Math.floor(Math.random() * available.length) : 0,
        { mode: shuffle ? 'shuffle' : 'sequential' })
    } catch (cause) { notify(errorText(cause, '暂时无法播放')) }
    finally { setStarting(false) }
  }

  return <section className={`collection-page entity-page local-entity-page ${artist ? 'local-artist-page' : 'local-album-page'}`}>
    <div tabIndex={artist && canEdit ? 0 : undefined} {...editGesture}>
      <CollectionHero title={summary.name} artUrl={summary.artUrl} kind={artist ? 'artist' : 'album'} count={trackCount}
        subtitle={artist ? 'NAS 曲库' : summary.artist?.name ? <EntityLink kind="artists" entity={summary.artist} /> : undefined}
        playDisabled={starting || !trackCount || !entity.value} onPlay={() => void playAll(false)}>
        {entity.value && <SortButton descending={descending} order={artist ? '入库时间' : '专辑曲序'}
          onSort={() => update({ direction: descending ? 'asc' : 'desc' })} />}
        {!artist && entity.value && <CollectionMenu label="专辑操作">{close => <>
          <button type="button" role="menuitem" disabled={starting || !trackCount} onClick={() => { close(); void playAll(true) }}><Shuffle size={17} aria-hidden="true" />随机播放</button>
          <button type="button" role="menuitem" onClick={() => { close(); setPlaylist(true) }}><Plus size={17} aria-hidden="true" />添加专辑至歌单</button>
          <button type="button" role="menuitem" onClick={() => { close(); setEditor(true) }}><Pencil size={17} aria-hidden="true" />编辑专辑资料</button>
        </>}</CollectionMenu>}
      </CollectionHero>
    </div>
    {missing ? <Empty title="NAS 暂未收录"><Link className="secondary-button" to="/library">返回曲库</Link></Empty> :
      <div className="local-entity-tracks">
        <div id={trackSection} aria-busy={entity.loading || tracks.loading || complete.loading || undefined}>
          {(entity.loading || tracks.loading) && <Loading />}
          {Boolean(entity.error || tracks.error) && <ErrorState message={errorText(entity.error ?? tracks.error, '暂时无法读取 NAS 歌曲')}
            retry={entity.error ? entity.retry : tracks.retry} />}
          {tracks.value && !trackCount && <Empty title="暂无本地歌曲" />}
          {visibleTracks.length > 0 && <CollectionTracks items={visibleTracks} total={trackCount} playbackItems={complete.value ?? firstPage}
            hideAlbum={!artist} numberOffset={(trackPage - 1) * TRACK_PAGE} descendingTotal={descending ? trackCount : undefined} />}
          {complete.loading && <Loading />}
          {Boolean(complete.error) && <ErrorState message={errorText(complete.error, '暂时无法读取全部歌曲')} retry={complete.retry} />}
        </div>
        {artist && tracks.value && trackCount > ARTIST_PREVIEW && <button type="button" className="local-artist-tracks-toggle" aria-expanded={expanded}
          aria-controls={trackSection} onClick={() => setExpanded(value => !value)}>
          {expanded ? '收起歌曲' : `查看全部 ${trackCount} 首歌曲`}
          {expanded ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
        </button>}
        {!artist && tracks.value && <PageNav page={page} total={trackCount} size={TRACK_PAGE} setPage={setPage} label="专辑歌曲分页" />}
      </div>}
    {artist && entity.value && <section className="local-artist-albums" aria-labelledby={albumsHeading} aria-busy={catalog.loading || undefined}>
      <header><h2 id={albumsHeading}>本地专辑</h2><span>{catalog.value?.total ?? entity.value.albumCount ?? 0} 张</span></header>
      {catalog.loading && <Loading />}
      {Boolean(catalog.error) && <ErrorState message={errorText(catalog.error, '暂时无法读取本地专辑')} retry={catalog.retry} />}
      {catalog.value?.total === 0 && <Empty title="暂无本地专辑" />}
      {catalog.value && catalog.value.items.length > 0 && <ul className="entity-grid album-grid">
        {catalog.value.items.map(album => <li className="entity-card" key={album.id}>
          <EntityLink className="entity-card-identity" kind="albums" entity={album} artist={album.artist?.name}>
            <Cover src={album.artUrl} /><strong title={album.name}>{album.name}</strong>
          </EntityLink>
          {album.year && <small>{album.year}</small>}
        </li>)}
      </ul>}
      {catalog.value && <PageNav page={page} total={catalog.value.total} size={CARD_PAGE} setPage={setPage} label="本地专辑分页" />}
    </section>}
    {editor && entity.value && <EntityEditor entity={entity.value} kind={kind} close={() => setEditor(false)} />}
    {playlist && entity.value && <AlbumPlaylist album={entity.value} close={() => setPlaylist(false)} />}
  </section>
}

function NetworkTrackDetails({ track, close }: { track: Track; close: () => void }) {
  const load = useCallback(() => api.technical(track.id), [track.id])
  const result = useResource(load)
  const rate = result.value?.bitrate ?? track.bitrate
  const { sampleRate, bitDepth } = result.value ?? {}
  const details = [
    ['大小', track.size ? formatMegabytes(track.size) : undefined],
    ['时长', track.durationMs ? formatTime(track.durationMs) : undefined],
    ['码率', rate ? `${rate} kbps` : undefined],
    ['采样率', sampleRate ? `${sampleRate / 1000} kHz` : undefined],
    ['位深', bitDepth ? `${bitDepth} bit` : undefined],
  ]
  return <Modal title={`${track.title} · NAS 音频详情`} onClose={close}>
    {result.loading && <Loading />}
    {!!result.error && <ErrorState message={errorText(result.error, '暂时无法读取音频详情')} retry={result.retry} />}
    <dl className="overtone-library-stats">{details.map(([label, value]) =>
      <div key={label}><dt>{label}</dt><dd>{value ?? '—'}</dd></div>)}</dl>
  </Modal>
}

function NetworkTracks({ tracks, view, descending, retry }: {
  tracks: Track[]; view: CatalogView; descending: boolean; retry: () => void
}) {
  const player = usePlayback()
  const collections = useCollections()
  const [technical, setTechnical] = useState<Track>()
  const ordered = orderedItems(tracks.map((track, index) => ({ track, position: index + 1 })), descending)
  async function playLocal(local: Track, remote: Track) {
    try {
      const current = await api.track(local.id)
      await player.playTrack([current], 0)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        retry()
        await player.playTrack([remote], 0)
        return
      }
      collections.notify(errorText(cause, '这首歌曲暂时无法播放'))
    }
  }
  return <>
    <ul className={`track-list${view === 'grid' ? ' track-card-grid' : ''}`}>
      {ordered.map(({ track, position }) => {
        const catalogPosition = position
        const key = `${trackKey(track)}:${position}`
        if (!track.localTrack) return <OnlineRow key={key} track={track} catalogPosition={catalogPosition} />
        const local = track.localTrack
        return <LibraryTrackRow key={key} editTarget={local} track={local} catalogPosition={catalogPosition}
          current={player.track?.id === local.id && !player.track.source} pending={player.pending}
          onPlay={() => void playLocal(local, track)}
          leadingAction={<FavoriteButton active={collections.favorite(local)} onClick={() => collections.toggleFavorite(local)} />}
          actions={<IconButton label={`${local.title}的音频详情`} onClick={() => setTechnical(local)}><Info size={18} /></IconButton>} />
      })}
    </ul>
    {technical && <NetworkTrackDetails track={technical} close={() => setTechnical(undefined)} />}
  </>
}

function NetworkEntity({ kind, id, source }: { kind: EntityKind; id: string; source: string }) {
  const { state } = useLocation()
  const { params, page, update, setPage } = usePageParameters()
  const hint = (state as { entityHint?: EntityHint } | null)?.entityHint
  const artist = kind === 'artists'
  const albums = artist && params.get('tab') === 'albums'
  const [display, setDisplay] = useState<CatalogView>()
  const view = display ?? (albums ? 'grid' : 'list')
  const descending = params.get('direction') === 'desc'
  const loadIdentity = useCallback(() => api.onlineEntity(kind, source, id), [kind, source, id])
  const loadSongs = useCallback(() => api.onlineArtistTracks(source, id, (page - 1) * 3), [source, id, page])
  const entity = useResource(loadIdentity)
  const songs = useResource(loadSongs, artist && !albums)
  const sources = useResource(api.sources, true, false)
  const summary = entity.value ?? {
    id, name: hint?.name || params.get('name') || LABEL[kind], artUrl: hint?.artUrl,
    artist: hint?.artist || (params.get('artist') ? { id: '', name: params.get('artist')! } : undefined),
  }
  const sourceName = sources.value?.sources.find(item => item.id === source)?.name
  const tracks = (artist ? songs.value?.tracks : entity.value?.tracks) ?? []
  const artistAlbums = entity.value?.albums ?? []
  const catalog = orderedItems(artistAlbums, descending).slice((page - 1) * CARD_PAGE, page * CARD_PAGE)
  const result = artist && !albums ? songs : entity
  const failedAlbums = songs.value?.failedAlbums ?? 0
  const count = albums ? artistAlbums.length : tracks.length
  function retry() {
    api.invalidateOnlineDetails()
    result.retry()
  }
  return <section className="collection-page entity-page overtone-entity-layout">
    <DetailArtwork src={summary.artUrl} />
    <div className="overtone-entity-meta">
      <EntityHeader entity={summary} kind={kind} source={source} sourceName={sourceName}>
        {!artist && tracks.length > 0 && <AlbumDownloadButton id={id} source={source} tracks={tracks} />}
      </EntityHeader>
    </div>
    <div className="overtone-entity-results">
      <div className="entity-toolbar">
        {artist && <EntityTabs albums={albums} onChange={tab => update({ tab, direction: '' })} />}
        <DisplayControls descending={descending} onSort={() => update({ direction: descending ? '' : 'desc' }, false)}
          order={artist && !albums ? '本页音源曲序' : albums ? '音源专辑顺序' : '音源曲序'} view={view} onView={setDisplay} />
      </div>
      <ResourceSection network count={count} unit={albums ? '张' : '首'} loading={result.loading} error={result.error}
        partial={artist && !albums && failedAlbums ? `${failedAlbums} 张专辑暂时无法加载` : undefined} retry={retry}>
        {albums ? catalog.length > 0 && <EntityGrid items={catalog} kind="albums" source={source}
          offset={(page - 1) * CARD_PAGE} descendingTotal={descending ? artistAlbums.length : undefined} view={view} action={album =>
            <AlbumDownloadButton id={album.id} source={source} albumName={album.name} />} />
          : result.value && <NetworkTracks tracks={tracks} view={view} descending={descending} retry={retry} />}
        {albums && <PageNav page={page} total={artistAlbums.length} size={CARD_PAGE} setPage={setPage} />}
        {artist && !albums && songs.value && <PageNav page={page} total={songs.value.albumTotal} size={3} setPage={setPage} />}
      </ResourceSection>
    </div>
  </section>
}

export function EntityPage() {
  const { kind, id, source } = useParams()
  if (!id || (kind !== 'artists' && kind !== 'albums')) return <Empty title="找不到音乐资料"><Link to="/library">返回曲库</Link></Empty>
  return source ? <NetworkEntity key={`${source}:${kind}:${id}`} kind={kind} id={id} source={source} />
    : <LocalEntity key={`${kind}:${id}`} kind={kind} id={id} />
}
