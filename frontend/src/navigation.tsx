import { useMobileLayout } from './metadata-links'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { Download, ListMusic, Monitor, Pencil, Plus, Search, Smartphone, Trash2 } from 'lucide-react'
import { NavLink, useLocation, useNavigate } from 'react-router'
import { api, errorText } from './api'
import { useCollections } from './collections'
import type { Playlist } from './model'
import { CollectionMenu } from './collection-layout'
import './playlist-management.css'
import { Cover, ErrorState, IconButton, Loading, Modal } from './ui'

export function GlobalSearch({ showShortcut = false }: { showShortcut?: boolean }) {
  const location = useLocation()
  const navigate = useNavigate()
  const search = new URLSearchParams(location.pathname === '/search' ? location.search : sessionStorage.getItem('mymusic:search') ?? '')
  const query = search.get('q') ?? ''
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const values = new FormData(event.currentTarget)
    const text = String(values.get('q') ?? '').trim()
    search.set('q', text)
    search.delete('page')
    search.delete('lp')
    search.delete('tab')
    navigate(`/search?${search}`, { replace: location.state?.overtonePlayer === true })
  }
  useEffect(() => {
    if (location.pathname === '/search') sessionStorage.setItem('mymusic:search', location.search)
  }, [location.pathname, location.search])
  return <form className="global-search" role="search" onSubmit={submit} key={query}>
    <button type="submit" className="icon-button" aria-label="搜索"><Search size={19} /></button>
    <input id="global-search" name="q" type="search" maxLength={150} aria-label="搜索关键词" defaultValue={query} placeholder="搜索歌曲、歌手或专辑" />
    {showShortcut && <kbd className="global-search-shortcut" aria-hidden="true">{navigator.platform.startsWith('Mac') ? '⌘ K' : 'Ctrl K'}</kbd>}
  </form>
}

export function CreatePlaylistDialog({ close }: { close: () => void }) {
  const collection = useCollections()
  const navigate = useNavigate()
  const location = useLocation()
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      const playlist = await collection.createPlaylist(name)
      close()
      navigate(`/playlists/${encodeURIComponent(playlist.id)}`, { replace: location.state?.overtonePlayer === true })
    } catch (cause) { setError(errorText(cause, '无法新建歌单')) }
    finally { setBusy(false) }
  }
  return <Modal title="新建歌单" onClose={close}>
    <form className="edit-form" onSubmit={event => void submit(event)}>
      <label>歌单名称<input autoFocus required maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label>
      <button className="primary-button" disabled={busy || !name.trim()}>创建</button>
    </form>
    {error && <ErrorState message={error} />}
  </Modal>
}

export function PlaylistManagement({ playlist, label = '歌单更多操作', onChanged }: {
  playlist: Playlist; label?: string; onChanged?: () => void
}) {
  const collection = useCollections()
  const navigate = useNavigate()
  const location = useLocation()
  const returnFocus = useRef<HTMLButtonElement>(null)
  const [dialog, setDialog] = useState<'rename' | 'delete'>()
  const [name, setName] = useState(playlist.name)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  function open(next: 'rename' | 'delete', trigger: HTMLButtonElement) {
    returnFocus.current = trigger
    setError('')
    setName(playlist.name)
    setDialog(next)
  }
  function dismiss() {
    setDialog(undefined)
    setError('')
    requestAnimationFrame(() => returnFocus.current?.focus({ preventScroll: true }))
  }
  async function rename(event: FormEvent) {
    event.preventDefault()
    if (busy || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      await collection.editPlaylist(playlist.id, name.trim())
      collection.notify('歌单已更新')
      onChanged?.()
      dismiss()
    } catch (cause) { setError(errorText(cause, '无法修改歌单名称')) }
    finally { setBusy(false) }
  }
  async function remove() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await collection.removePlaylist(playlist.id)
      setDialog(undefined)
      if (location.pathname === `/playlists/${encodeURIComponent(playlist.id)}`) navigate('/playlists', { replace: true })
      else requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.sidebar-playlists-heading [aria-label="新建歌单"]')?.focus())
    } catch (cause) { setError(errorText(cause, '无法删除歌单')) }
    finally { setBusy(false) }
  }

  return <>
    <CollectionMenu label={label} popupClassName="playlist-settings-menu">{(close, trigger) => <>
      <button type="button" role="menuitem" onClick={() => { close(false); open('rename', trigger) }}><Pencil size={16} />修改歌单名称</button>
      <button type="button" role="menuitem" className="danger" onClick={() => { close(false); open('delete', trigger) }}><Trash2 size={16} />删除歌单</button>
    </>}</CollectionMenu>
    {dialog === 'rename' && <Modal title="修改歌单名称" className="collection-confirm" hideClose onClose={() => { if (!busy) dismiss() }}>
      <form className="edit-form collection-rename" onSubmit={event => void rename(event)}>
        <label>歌单名称<input autoFocus required maxLength={80} value={name} onChange={event => setName(event.target.value)} /></label>
        {error && <ErrorState message={error} />}
        <div className="collection-dialog-actions">
          <button type="button" className="secondary-button" onClick={dismiss} disabled={busy}>取消</button>
          <button type="submit" className="primary-button" disabled={busy || !name.trim() || name.trim() === playlist.name}>保存</button>
        </div>
      </form>
    </Modal>}
    {dialog === 'delete' && <Modal title={`删除歌单「${playlist.name}」？`} className="collection-confirm" hideClose onClose={() => { if (!busy) dismiss() }}>
      {error && <ErrorState message={error} />}
      <div className="collection-dialog-actions">
        <button type="button" className="secondary-button" autoFocus onClick={dismiss} disabled={busy}>取消</button>
        <button type="button" className="collection-delete-button" disabled={busy} onClick={() => void remove()}>删除歌单</button>
      </div>
    </Modal>}
  </>
}

export function SidebarPlaylists({ compact, expand }: { compact: boolean; expand: () => void }) {
  const { playlists } = useCollections()
  const location = useLocation()
  const [open, setOpen] = useState(true)
  const [creating, setCreating] = useState(false)
  function toggle() {
    if (compact) { expand(); setOpen(true) }
    else setOpen(!open)
  }
  return <div className="sidebar-playlists">
    <div className="sidebar-playlists-heading">
      <button className="nav-link" aria-expanded={!compact && open} title="我的歌单" onClick={toggle}><ListMusic size={18} /><span>歌单</span></button>
      {!compact && <IconButton label="新建歌单" onClick={() => setCreating(true)}><Plus size={18} /></IconButton>}
    </div>
    {!compact && open && <div className="sidebar-playlist-list">
      {[...playlists].sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? '')).map(playlist => <div className="sidebar-playlist" key={playlist.id}>
        <NavLink replace={location.state?.overtonePlayer === true} className={({ isActive }) => `nav-link${isActive ? ' is-active' : ''}`} to={`/playlists/${encodeURIComponent(playlist.id)}`} title={playlist.name}
          onContextMenu={event => { event.preventDefault(); event.currentTarget.parentElement?.querySelector<HTMLButtonElement>('.collection-menu-trigger')?.click() }}>
          <Cover src={playlist.artUrl} fallback={<ListMusic size={16} />} /><span>{playlist.name}</span>
        </NavLink>
        <PlaylistManagement playlist={playlist} label={`${playlist.name} 更多操作`} />
      </div>)}
    </div>}
    {creating && <CreatePlaylistDialog close={() => setCreating(false)} />}
  </div>
}

const downloads = [
  { platform: 'android', title: 'Android', icon: Smartphone, action: '下载 APK' },
  { platform: 'windows', title: 'Windows 10/11 · x64', icon: Monitor, action: '下载 Windows 安装包' },
] as const

export function AppDownload() {
  const mobile = useMobileLayout()
  const location = useLocation()
  const [open, setOpen] = useState(() => new URLSearchParams(location.search).get('download') === 'app')
  const [packages, setPackages] = useState<Awaited<ReturnType<typeof api.appDownloads>>>()
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!open) return
    let active = true
    setError('')
    setPackages(undefined)
    void api.appDownloads().then(value => {
      if (active) setPackages(value)
    }).catch(cause => {
      if (active) setError(errorText(cause, '暂时无法读取安装包信息'))
    })
    return () => { active = false }
  }, [open, attempt])
  return <>
    {!mobile && <button type="button" className="apk-link" aria-label="下载 APP" onClick={() => setOpen(true)}><span>下载 APP</span><Download size={19} aria-hidden="true" /></button>}
    {open && <Modal title="下载 overtone" onClose={() => setOpen(false)}>
      {error ? <ErrorState message={error} retry={() => setAttempt(value => value + 1)} />
        : !packages ? <Loading label="正在读取安装包" />
        : <ul className="app-downloads">{downloads.map(({ platform, title, icon: Icon, action }) => {
          const release = packages[platform]
          return <li key={platform}>
            <Icon aria-hidden="true" size={23} strokeWidth={1.6} />
            <div className="app-download-summary"><strong>{title}</strong>
              <small>{release.status === 'ready'
                ? `${release.versionName} · ${(release.size / 1048576).toFixed(1)} MB`
                : release.status === 'unpublished' ? '暂未发布' : '暂时无法读取安装包'}</small>
            </div>
            {release.status === 'ready' && <a className="primary-button" href={release.downloadPath} download>{action}</a>}
            {release.status === 'error' && <button type="button" className="text-button" onClick={() => setAttempt(value => value + 1)}>重试</button>}
          </li>
        })}</ul>}
    </Modal>}
  </>
}
