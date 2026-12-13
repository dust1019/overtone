import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronLeft, ChevronRight, Download as DownloadIcon, HardDrive, Heart, LoaderCircle, TriangleAlert } from 'lucide-react'
import { api, errorText } from './api'
import { useCollections } from './collections'
import { isTrackCachedOnDevice, useDeviceCache } from './device-cache'
import { browserDownloadPath, downloadKey as key, localDownloadId, useDeviceDownloads } from './device-downloads'
import { formatMegabytes, type Download, type Track } from './model'
import { Empty, ErrorState, IconButton, Loading, Modal } from './ui'

const Downloads = createContext<{
  jobs: Map<string, Download>
  pendingFavorites: Set<string>
  submitFavorite: (track: Track) => void
  submit: (track: Track) => void
  submitAlbum: (id: string, source: string) => Promise<Awaited<ReturnType<typeof api.addAlbumDownload>> | undefined>
  deviceDownloads?: ReturnType<typeof useDeviceDownloads>
}>({ jobs: new Map(), pendingFavorites: new Set(), submitFavorite: () => {}, submit: () => {}, submitAlbum: async () => undefined })
const taskKey = (task: Download) => JSON.stringify(task.upstreamId !== undefined && task.historyId === undefined ? ['SQMusic', task.upstreamId] : [task.source, task.id, task.historyId])

function downloaded() {
  api.invalidateOnlineDetails()
  window.dispatchEvent(new Event('mymusic:download'))
}

export function DownloadProvider({ userId, offline, children }: { userId: string; offline: boolean; children: ReactNode }) {
  const [jobs, setJobs] = useState(new Map<string, Download>())
  const [jobsReady, setJobsReady] = useState(false)
  const [pendingFavorites, setPendingFavorites] = useState(new Set<string>())
  const favoriteIntents = useRef(new Set<string>())
  const savingFavorites = useRef(new Set<string>())
  const active = useRef(new Map<string, Download>())
  const pending = useRef(new Set<string>())
  const revision = useRef(0)
  const { notify } = useCollections()
  const deviceDownloads = useDeviceDownloads({ userId, offline, jobs, jobsReady, submitNas: submit, notify })
  useEffect(() => {
    if (offline) return
    let disposed = false
    let refreshing = false
    async function refresh() {
      if (refreshing) return
      refreshing = true
      const started = revision.current
      try {
        const [{ downloads }, favorites] = await Promise.all([api.downloads(), api.pendingFavorites().catch(() => undefined)])
        if (disposed || revision.current !== started) return
        const updated = new Map(downloads.map(job => [key(job.source, job.id), job]))
        const submitting = new Set([...pending.current, ...savingFavorites.current])
        for (const [id, job] of updated) {
          const previous = active.current.get(id)
          if (submitting.has(id)) {
            if (previous) updated.set(id, previous)
            continue
          }
          const deviceRequested = deviceDownloads.requested(id)
          const indexedForDevice = deviceRequested && job.trackId && previous?.trackId !== job.trackId
          if (job.status === 'downloaded' && (previous?.status === 'downloading' || indexedForDevice)) {
            if (favoriteIntents.current.has(id)) notify('下载完成，已收藏')
            else if (!deviceRequested) notify('下载完成，已加入曲库')
            downloaded()
          }
          if (job.status === 'failed' && previous?.status === 'downloading' && !(deviceRequested && job.stage === 'retry')) {
            notify(job.error || '下载失败，可重试', 'error')
          }
        }
        for (const [id, job] of active.current) if (!updated.has(id) && (submitting.has(id) || job.status === 'failed')) updated.set(id, job)
        if (favorites) {
          const intents = new Set([...savingFavorites.current, ...favorites.pending.map(row => key(row.source, row.id))])
          // The two polling responses may straddle the transaction that saves the favorite.
          for (const id of favoriteIntents.current) if (updated.get(id)?.status === 'downloading') intents.add(id)
          favoriteIntents.current = intents
          setPendingFavorites(intents)
        }
        active.current = updated
        setJobs(updated)
        setJobsReady(true)
      } catch { /* Retry the lightweight request without disturbing the current song state. */ }
      finally { refreshing = false }
    }
    const refreshVisible = () => { if (!document.hidden) void refresh() }
    void refresh()
    const timer = setInterval(refreshVisible, 2200)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => { disposed = true; clearInterval(timer); document.removeEventListener('visibilitychange', refreshVisible) }
  }, [notify, offline])

  function update(id: string, job?: Download) {
    revision.current++
    const next = new Map(active.current)
    if (job) next.set(id, job)
    else next.delete(id)
    active.current = next
    setJobs(next)
  }

  function submit(track: Pick<Track, 'id' | 'source'>) {
    if (!track.source || offline) return
    const source = track.source
    const id = key(source, track.id)
    const state = active.current.get(id)?.status
    if (pending.current.has(id) || state === 'downloading' || state === 'downloaded') return
    pending.current.add(id)
    update(id, { id: track.id, source, status: 'downloading', queued: true })
    void api.addDownload(track.id, source).then(job => {
      if (savingFavorites.current.has(id)) return
      update(id, job)
      if (job.status === 'failed' && !(deviceDownloads.requested(id) && job.stage === 'retry')) notify(job.error || '下载失败，可重试', 'error')
      if (job.status === 'downloaded') {
        if (favoriteIntents.current.has(id)) notify('已收藏')
        else if (!deviceDownloads.requested(id)) notify('已在曲库中')
        downloaded()
      }
    }).catch(cause => {
      if (savingFavorites.current.has(id)) return
      update(id, { id: track.id, source, status: 'failed' })
      notify(errorText(cause, '下载失败，可重试'), 'error')
    }).finally(() => pending.current.delete(id))
  }

  function submitFavorite(track: Track) {
    if (!track.source || offline) return
    const source = track.source
    const id = key(source, track.id)
    const previous = active.current.get(id)
    const alreadyPending = favoriteIntents.current.has(id)
    if (savingFavorites.current.has(id) || (alreadyPending && previous?.status !== 'failed')) return
    savingFavorites.current.add(id)
    favoriteIntents.current = new Set(favoriteIntents.current).add(id)
    setPendingFavorites(favoriteIntents.current)
    const optimistic: Download = { id: track.id, source, status: 'downloading' }
    update(id, optimistic)
    void api.favoriteOnline(source, track.id).then(job => {
      update(id, job)
      if (job.status === 'failed') notify(job.error || '下载失败，可重试', 'error')
      if (job.status === 'downloaded') {
        notify('已收藏')
        downloaded()
      }
    }).catch(cause => {
      if (!alreadyPending) {
        const next = new Set(favoriteIntents.current)
        next.delete(id)
        favoriteIntents.current = next
        setPendingFavorites(next)
      }
      if (active.current.get(id) === optimistic) update(id, previous)
      notify(errorText(cause, '无法收藏并下载'), 'error')
    }).finally(() => savingFavorites.current.delete(id))
  }

  async function submitAlbum(id: string, source: string) {
    if (offline) return
    const result = await api.addAlbumDownload(id, source)
    revision.current++
    const next = new Map(active.current)
    result.downloads.forEach(job => next.set(key(job.source, job.id), job))
    active.current = next
    setJobs(next)
    const counts = [
      result.queuedCount && `新加入 ${result.queuedCount} 首`,
      result.existingCount && `NAS 已有 ${result.existingCount} 首`,
      result.activeCount && `已在下载队列 ${result.activeCount} 首`,
    ].filter(Boolean)
    notify(counts.join(' · ') || '专辑没有可添加的歌曲')
    if (result.existingCount) downloaded()
    return result
  }
  return <Downloads.Provider value={{ jobs, pendingFavorites, submitFavorite, submit, submitAlbum, deviceDownloads }}>{children}</Downloads.Provider>
}

export function DownloadSpinner({ size = 20, progressLabel }: { size?: number; progressLabel?: string }) {
  return <LoaderCircle size={size} className="spin" aria-hidden={!progressLabel || undefined}
    role={progressLabel ? 'progressbar' : undefined} aria-label={progressLabel} />
}

export function OnlineFavoriteButton({ track }: { track: Track }) {
  const store = useContext(Downloads)
  if (!track.source) return null
  const id = key(track.source, track.id)
  const pending = store.pendingFavorites.has(id)
  const status = store.jobs.get(id)?.status
  const retry = pending && status === 'failed'
  const complete = pending && status === 'downloaded'
  const loading = pending && !retry && !complete
  const label = loading ? '下载中，完成后自动收藏' : retry ? '重试收藏下载' : complete ? '已收藏' : '收藏并下载'
  return <IconButton label={label} aria-busy={loading || undefined}
    className={complete ? 'marked' : undefined} disabled={loading || complete} onClick={() => store.submitFavorite(track)}>
    {loading ? <DownloadSpinner />
      : <Heart size={20} fill={complete ? 'currentColor' : 'none'} />}
  </IconButton>
}

export function useDownload(track?: Track) {
  const store = useContext(Downloads)
  const id = track?.source ? key(track.source, track.id) : undefined
  return { job: id ? store.jobs.get(id) : undefined, submit: store.submit, deviceDownloads: store.deviceDownloads }
}

export function AlbumDownloadButton({ id, source, tracks, albumName }: {
  id: string; source: string; tracks?: Track[]; albumName?: string
}) {
  const { jobs, submitAlbum } = useContext(Downloads)
  const { notify } = useCollections()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [submitted, setSubmitted] = useState<Download[]>()
  const states = tracks?.map(track => track.localTrackId || track.localTrack ? 'downloaded'
    : jobs.get(key(source, track.id))?.status ?? track.downloadStatus ?? 'idle')
    ?? submitted?.map(job => jobs.get(key(source, job.id))?.status ?? job.status)
  const remaining = states?.some(status => status === 'idle' || status === 'failed') ?? true
  const active = states?.filter(status => status === 'downloading').length ?? 0
  const loading = busy || (active > 0 && !remaining)
  const label = busy ? '正在提交' : remaining ? '下载该专辑' : active ? `下载中 · ${active} 首`
    : states?.length ? '已全部收录' : '没有可下载的歌曲'
  async function submit() {
    setBusy(true)
    setError('')
    try {
      const result = await submitAlbum(id, source)
      if (albumName !== undefined && result) setSubmitted(result.downloads)
    } catch (cause) {
      const message = errorText(cause, '暂时无法下载整张专辑')
      if (albumName !== undefined) notify(message)
      else setError(message)
    } finally { setBusy(false) }
  }
  if (albumName !== undefined) {
    const Icon = remaining ? DownloadIcon : Check
    return <IconButton label={`${label} · ${albumName}`} aria-busy={loading || undefined}
      disabled={busy || !remaining} onClick={() => void submit()}>
      {loading ? <DownloadSpinner size={19} /> : <Icon size={19} aria-hidden="true" />}
    </IconButton>
  }
  return <>
    <button className="primary-button album-download-button" aria-busy={loading || undefined}
      disabled={busy || !remaining} onClick={() => void submit()}>
      {label}{loading ? <DownloadSpinner size={17} /> : <DownloadIcon size={17} aria-hidden="true" />}
    </button>
    {error && <span className="muted" role="alert">{error}</span>}
  </>
}

export function DownloadButton({ track }: { track: Track }) {
  const { job, submit } = useDownload(track)
  const state = job?.status ?? track.downloadStatus ?? 'idle'
  const downloading = state === 'downloading'
  const label = downloading ? (job?.queued ? '等待下载' : '下载中')
    : state === 'downloaded' ? '已下载' : state === 'failed' ? '重试下载' : '下载至 NAS'
  return <IconButton label={label} aria-busy={downloading || undefined} className={`download-button download-${state}`}
    disabled={downloading || state === 'downloaded'} onClick={() => submit(track)}>
    <DownloadGlyph state={state} />
  </IconButton>
}

export function SearchDownloadButton({ track }: { track: Track }) {
  const cache = useDeviceCache()
  const { jobs, deviceDownloads, submit } = useContext(Downloads)
  const [trigger, setTrigger] = useState<HTMLButtonElement>()
  const descriptionId = useId()
  const id = key(track.source, track.id)
  const job = jobs.get(id)
  const localId = localDownloadId(track, job)
  const pending = localId ? cache.pending.get(localId) : undefined
  const cached = cache.supported && isTrackCachedOnDevice(track, cache.tracks, localId)
  const localBusy = Boolean(deviceDownloads?.requests.has(id) || (pending && !pending.error))
  const nasBusy = !localId && ((job?.status ?? track.downloadStatus) === 'downloading' || job?.status === 'downloaded' || job?.stage === 'retry')
  const nasProgress = job?.stage === 'retry' ? '等待 NAS 自动重试'
    : job?.stage === 'indexing' || job?.status === 'downloaded' ? '等待 NAS 入库'
      : job?.queued === false ? '正在下载至 NAS' : '等待下载至 NAS'
  const localProgress = !localId ? nasProgress : cache.supported ? '正在下载至本设备' : '正在准备浏览器下载'
  const deviceFailed = deviceDownloads?.failed.has(id) || Boolean(pending?.error)
  const nasFailed = !nasBusy && !localId && job?.status === 'failed'
  const busy = !cached && (localBusy || nasBusy)
  const state: Download['status'] = cached ? 'downloaded' : busy ? 'downloading' : deviceFailed || nasFailed ? 'failed' : 'idle'
  const status = cached ? '已在本设备' : localBusy ? localProgress : nasBusy ? nasProgress
    : deviceFailed ? '本地下载失败，可重试' : nasFailed ? 'NAS 下载失败，可重试' : undefined
  const localOption = <>
    <strong>下载至本地</strong>
    <DownloadGlyph state={cached ? 'downloaded' : localBusy ? 'downloading' : 'idle'} />
  </>

  function close() {
    setTrigger(undefined)
    requestAnimationFrame(() => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }) })
  }

  return <>
    <IconButton label="下载歌曲" title={status ?? '下载歌曲'} aria-haspopup="dialog" aria-expanded={Boolean(trigger)}
      aria-describedby={status ? descriptionId : undefined} aria-busy={busy || undefined} className={`download-button download-${state}`}
      onClick={event => setTrigger(event.currentTarget)}>
      <DownloadGlyph state={state} />
    </IconButton>
    {status && <span id={descriptionId} className="sr-only">{status}</span>}
    {trigger && createPortal(<Modal title="下载歌曲" onClose={close} className="search-download-dialog">
      <p className="modal-subtitle search-download-title">{track.title}</p>
      <div className="menu-actions search-download-options">
        {!cache.supported && localId && !localBusy
          ? <a href={browserDownloadPath(localId)} download aria-label="下载至本地" onClick={close}>{localOption}</a>
          : <button type="button" aria-label="下载至本地" aria-busy={!cached && localBusy || undefined}
            aria-description={cached ? '已在本设备' : localBusy ? localProgress : undefined}
            disabled={cached || localBusy || !deviceDownloads} onClick={() => { close(); deviceDownloads?.start(track) }}>
            {localOption}
          </button>}
        <button type="button" aria-label="下载至 NAS" aria-busy={nasBusy || undefined}
          aria-description={localId ? '已保存在 NAS' : nasBusy ? nasProgress : undefined}
          disabled={Boolean(localId || nasBusy)} onClick={() => { close(); submit(track) }}>
          <strong>下载至 NAS</strong>
          {localId ? <Check size={20} aria-hidden="true" /> : nasBusy ? <DownloadSpinner /> : <HardDrive size={20} aria-hidden="true" />}
        </button>
      </div>
    </Modal>, document.body)}
  </>
}

function DownloadGlyph({ state }: { state: Download['status'] }) {
  if (state === 'downloading') return <DownloadSpinner />
  const Icon = state === 'downloaded' ? Check : state === 'failed' ? TriangleAlert : DownloadIcon
  return <Icon size={20} aria-hidden="true" />
}

const downloadViews = [
  { id: 'active', title: '正在下载', empty: '当前没有下载任务' },
  { id: 'complete', title: '已下载', empty: '还没有已下载的歌曲' },
  { id: 'history', title: '下载历史', empty: '还没有下载记录' },
] as const

function taskLabel(task: Download) {
  if (task.status === 'failed') return '下载失败'
  if (task.stage === 'indexing') return '下载完成 · 待入库'
  if (task.status === 'downloaded') return '已入库'
  if (task.status === 'idle') return '状态待确认'
  return task.queued ? '等待下载' : '正在下载'
}

function DownloadProgress({ task }: { task: Download }) {
  const transferring = !task.queued && (task.stage === 'loading' || task.stage === 'downloading')
  return <DownloadSpinner progressLabel={transferring ? `${task.title || '未知曲目'}的下载进度（暂无百分比）` : undefined} />
}

function taskTime(value?: string) {
  const date = value ? new Date(value) : undefined
  return date && Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN') : '—'
}

const tasksPerPage = 30
type TaskPage = { key: string; result?: { tasks: Download[]; total: number }; error?: string }

export function DownloadsPage() {
  const [tab, setTab] = useState<(typeof downloadViews)[number]>(downloadViews[0])
  const [page, setPage] = useState(1)
  const [loaded, setLoaded] = useState<TaskPage>()
  const [selected, setSelected] = useState<string>()
  const [revision, setRevision] = useState(0)
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState('')
  const { notify } = useCollections()
  const currentKey = tab.id + ':' + page
  const current = loaded?.key === currentKey ? loaded : undefined
  const pages = Math.max(1, Math.ceil((current?.result?.total ?? 0) / tasksPerPage))
  const task = current?.result?.tasks.find(item => taskKey(item) === selected)

  useEffect(() => {
    const request = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      if (request.signal.aborted) return
      try {
        const result = await api.downloadTasks(tab.id, tasksPerPage, (page - 1) * tasksPerPage, request.signal)
        if (request.signal.aborted) return
        if (page > 1 && !result.tasks.length && (page - 1) * tasksPerPage >= result.total) {
          setPage(Math.max(1, Math.ceil(result.total / tasksPerPage)))
          return
        }
        setLoaded({ key: currentKey, result })
      } catch (cause) {
        if (!request.signal.aborted) setLoaded(previous => ({
          key: currentKey, result: previous?.key === currentKey ? previous.result : undefined,
          error: errorText(cause, '暂时无法读取 SQMusic 下载任务'),
        }))
      } finally {
        if (!request.signal.aborted) timer = setTimeout(pollVisible, 10_000)
      }
    }
    function pollVisible() {
      if (request.signal.aborted) return
      if (!document.hidden) void refresh()
      else timer = setTimeout(pollVisible, 1500)
    }
    void refresh()
    return () => { request.abort(); clearTimeout(timer) }
  }, [currentKey, page, revision, tab.id])

  function choosePage(next: number) {
    setPage(next)
    setSelected(undefined)
  }

  async function retryTask(item: Download) {
    if (retrying) return
    setRetrying(true)
    setRetryError('')
    try {
      if (item.upstreamId !== undefined) await api.retryDownloadTask(item.upstreamId)
      else {
        const result = await api.addDownload(item.id, item.source)
        if (result.status === 'failed') throw Error(result.error || '暂时无法重试下载')
      }
      setSelected(undefined)
      setRevision(value => value + 1)
      notify('已提交重试')
    } catch (cause) { setRetryError(errorText(cause, '暂时无法重试下载')) }
    finally { setRetrying(false) }
  }

  return <section className="collection-page overtone-downloads">
    <header className="page-heading"><h1>NAS 下载</h1></header>
    <div className="tabs" aria-label="下载状态">
      {downloadViews.map(view => <button type="button" key={view.id} aria-pressed={view.id === tab.id} onClick={() => {
        if (view.id === tab.id) return
        setTab(view)
        choosePage(1)
      }}>{view.title}</button>)}
    </div>
    {current?.error && <ErrorState message={current.error} retry={() => setRevision(value => value + 1)} />}
    {!current && <Loading />}
    {!current?.error && current?.result?.tasks.length === 0 && <Empty title={tab.empty} />}
    {!!current?.result?.tasks.length && <ul className="overtone-download-list">
      {current.result.tasks.map(item => <li key={taskKey(item)}>
        <button type="button" className="setting-link" onClick={() => { setRetryError(''); setSelected(taskKey(item)) }}>
          <span><strong>{item.title || '未知曲目'}</strong><small className="muted">{item.artist || item.source}</small></span>
          <span className={item.status === 'failed' ? 'danger' : 'muted'}>{taskLabel(item)}</span>
          <time className="muted" dateTime={item.updatedAt || item.submittedAt}>{taskTime(item.updatedAt || item.submittedAt)}</time>
          {!current.error && item.status === 'downloading' ? <DownloadProgress task={item} /> : <DownloadIcon size={20} aria-hidden="true" />}
        </button>
      </li>)}
    </ul>}
    {pages > 1 && <nav className="pagination" aria-label="下载分页">
      <IconButton label="上一页" disabled={page <= 1} onClick={() => choosePage(page - 1)}><ChevronLeft size={20} /></IconButton>
      <span>第 {page} / {pages} 页</span>
      <IconButton label="下一页" disabled={page >= pages} onClick={() => choosePage(page + 1)}><ChevronRight size={20} /></IconButton>
    </nav>}
    {task && <Modal title={task.title || '下载详情'} onClose={() => { if (!retrying) setSelected(undefined) }}>
      <dl className="overtone-connection-data">
        <div><dt>歌手</dt><dd>{task.artist || '—'}</dd></div>
        {task.album && <div><dt>专辑</dt><dd>{task.album}</dd></div>}
        <div><dt>来源</dt><dd>{task.source}</dd></div>
        <div><dt>状态</dt><dd className="download-task-status">{taskLabel(task)}
          {!current?.error && task.status === 'downloading' && <DownloadProgress task={task} />}
        </dd></div>
        {task.submittedAt && <div><dt>提交时间</dt><dd>{taskTime(task.submittedAt)}</dd></div>}
        {task.updatedAt && <div><dt>更新时间</dt><dd>{taskTime(task.updatedAt)}</dd></div>}
        {task.sizeBytes !== undefined && <div><dt>大小</dt><dd>{formatMegabytes(task.sizeBytes)}</dd></div>}
      </dl>
      {task.stage === 'indexing' && <p className="muted">SQMusic 已报告下载完成，MyMusic 尚未在 NAS 曲库中匹配到可用文件。</p>}
      {(retryError || task.error) && <ErrorState message={retryError || task.error || ''} />}
      {task.status === 'failed' && !task.trackId && <button type="button" className="secondary-button" aria-busy={retrying || undefined}
        disabled={retrying} onClick={() => void retryTask(task)}>
        {retrying ? <><DownloadSpinner size={17} />正在重试</> : '重试下载'}
      </button>}
    </Modal>}
  </section>
}
