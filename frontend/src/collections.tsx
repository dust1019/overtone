import { createContext, useCallback, useContext, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Check, ListMusic, Plus } from 'lucide-react'
import { api, errorText } from './api'
import { type Playlist, type Track } from './model'
import { Empty, ErrorState, ErrorToast, Loading, Modal, SuccessToast, Toast } from './ui'

interface Collections {
  favorites: Track[]
  playlists: Playlist[]
  loading: boolean
  error: string
  favorite: (track: Track) => boolean
  toggleFavorite: (track: Track) => void
  choosePlaylist: (track: Track, onClose?: () => void) => void
  createPlaylist: (name: string, trackId?: string) => Promise<Playlist>
  removeTrack: (playlistId: string, trackId: string) => Promise<void>
  editPlaylist: (id: string, name: string) => Promise<Playlist>
  removePlaylist: (playlistId: string) => Promise<void>
  refresh: () => Promise<void>
  notify: (message: string, tone?: 'error') => void
}

const CollectionsContext = createContext<Collections | null>(null)

export function CollectionsProvider({ offline, children }: { offline: boolean; children: ReactNode }) {
  const [favorites, setFavorites] = useState<Track[]>([])
  const [playlists, setPlaylists] = useState<Playlist[]>([])
  const [loading, setLoading] = useState(!offline)
  const [allFavoritesLoaded, setAllFavoritesLoaded] = useState(false)
  const [error, setError] = useState('')
  const [playlistChoice, setPlaylistChoice] = useState<{ track: Track; onClose?: () => void }>()
  const [toast, setToast] = useState<{ message: string; tone?: 'error' }>()
  const [deleted, setDeleted] = useState<{ id: string; name: string; until: number }>()
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pendingFavorites = useRef(new Map<string, boolean>())
  const updateSequence = useRef(0)
  const active = useRef(true)

  const notify = useCallback((message: string, tone?: 'error') => {
    if (toastTimer.current) clearTimeout(toastTimer.current)
    setToast({ message, tone })
    toastTimer.current = setTimeout(() => setToast(undefined), 2800)
  }, [])

  const refresh = useCallback(async () => {
    if (offline || pendingFavorites.current.size) return
    const revision = updateSequence.current
    try {
      const [savedFavorites, savedPlaylists] = await Promise.all([api.favorites(), api.playlists()])
      if (!active.current || revision !== updateSequence.current) return
      setFavorites(savedFavorites.tracks)
      setPlaylists(savedPlaylists.playlists)
      setAllFavoritesLoaded(savedFavorites.total <= savedFavorites.tracks.length)
      setError('')
    } catch (cause) {
      if (active.current && revision === updateSequence.current) setError(errorText(cause, '暂时无法载入收藏与歌单'))
    } finally {
      if (active.current) setLoading(false)
    }
  }, [offline])

  useEffect(() => {
    active.current = true
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener('mymusic:track', refresh)
    window.addEventListener('mymusic:download', refresh)
    return () => {
      active.current = false
      window.removeEventListener('focus', refresh)
      window.removeEventListener('mymusic:track', refresh)
      window.removeEventListener('mymusic:download', refresh)
      if (toastTimer.current) clearTimeout(toastTimer.current)
    }
  }, [refresh])

  function favorite(track: Track) {
    return pendingFavorites.current.get(track.id) ?? (favorites.some(item => item.id === track.id) || (!allFavoritesLoaded && track.favorite === true))
  }

  function toggleFavorite(track: Track) {
    if (offline || pendingFavorites.current.has(track.id)) return
    const previous = favorite(track)
    const originalIndex = favorites.findIndex(item => item.id === track.id)
    pendingFavorites.current.set(track.id, !previous)
    updateSequence.current += 1
    setFavorites((items) => previous ? items.filter((item) => item.id !== track.id) : [track, ...items])
    void api.setFavorite(track.id, !previous).then(() => {
      window.dispatchEvent(new Event('mymusic:favorites'))
      notify(previous ? '已取消收藏' : '已收藏')
    }).catch((cause) => {
      setFavorites((items) => {
        if (!previous) return items.filter(item => item.id !== track.id)
        if (originalIndex < 0 || items.some(item => item.id === track.id)) return items
        const following = new Set(favorites.slice(originalIndex + 1).map(item => item.id))
        const nextIndex = items.findIndex(item => following.has(item.id))
        const index = nextIndex < 0 ? items.length : nextIndex
        return [...items.slice(0, index), track, ...items.slice(index)]
      })
      notify(errorText(cause, '暂时无法更新收藏'))
    }).finally(() => {
      pendingFavorites.current.delete(track.id)
      if (pendingFavorites.current.size === 0) void refresh()
    })
  }

  async function createPlaylist(name: string, trackId?: string) {
    updateSequence.current += 1
    const playlist = await api.createPlaylist(name.trim(), trackId)
    setPlaylists((items) => [...items, playlist])
    notify('歌单已创建')
    return playlist
  }

  async function updateTrack(playlistId: string, trackId: string, included: boolean) {
    updateSequence.current += 1
    await api.setPlaylistTrack(playlistId, trackId, included)
    setPlaylists((items) => items.map((item) => {
      if (item.id !== playlistId) return item
      const trackIds = included ? [...new Set([...item.trackIds, trackId])] : item.trackIds.filter((id) => id !== trackId)
      return { ...item, trackIds }
    }))
  }

  async function removePlaylist(playlistId: string) {
    const name = playlists.find(item => item.id === playlistId)?.name ?? '歌单'
    const until = Date.now() + 8500
    updateSequence.current += 1
    await api.deletePlaylist(playlistId)
    updateSequence.current += 1
    setPlaylists(items => items.filter(item => item.id !== playlistId))
    setDeleted({ id: playlistId, name, until })
  }

  useEffect(() => {
    if (!deleted) return
    const timeout = setTimeout(() => setDeleted(undefined), Math.max(0, deleted.until - Date.now()))
    return () => clearTimeout(timeout)
  }, [deleted])

  async function restorePlaylist() {
    if (!deleted) return
    setDeleted(undefined)
    try {
      const restored = await api.restorePlaylist(deleted.id)
      updateSequence.current += 1
      setPlaylists(items => items.some(item => item.id === restored.id) ? items : [...items, restored])
      notify('已恢复歌单')
      void refresh()
    } catch (cause) {
      notify(errorText(cause, '无法恢复歌单'))
    }
  }

  async function editPlaylist(id: string, name: string) {
    const playlist = await api.editPlaylist(id, { name })
    await refresh()
    return playlist
  }

  function closePlaylistChooser() {
    setPlaylistChoice(undefined)
    playlistChoice?.onClose?.()
  }

  return (
    <CollectionsContext.Provider value={{
      favorites, playlists, loading, error, favorite, toggleFavorite,
      choosePlaylist: (track, onClose) => setPlaylistChoice({ track, onClose }), createPlaylist, editPlaylist, removePlaylist, refresh, notify,
      removeTrack: (playlistId, trackId) => updateTrack(playlistId, trackId, false),
    }}>
      {children}
      {playlistChoice && (
        <PlaylistChooser
          track={playlistChoice.track} playlists={playlists} loading={loading}
          create={createPlaylist}
          add={(playlistId) => updateTrack(playlistId, playlistChoice.track.id, true)}
          onAdded={() => { closePlaylistChooser(); notify('已添加至歌单') }}
          onClose={closePlaylistChooser}
        />
      )}
      {deleted && <Toast className="overtone-undo"><span role="status">已删除「{deleted.name}」</span>
        <button type="button" className="text-button" onClick={() => void restorePlaylist()}>撤销</button>
      </Toast>}
      {!deleted && toast && (toast.tone === 'error' ? <ErrorToast message={toast.message} /> : <SuccessToast message={toast.message} />)}
    </CollectionsContext.Provider>
  )
}

function PlaylistChooser({
  track, playlists, loading, create, add, onAdded, onClose,
}: {
  track: Track
  playlists: Playlist[]
  loading: boolean
  create: (name: string, trackId?: string) => Promise<Playlist>
  add: (id: string) => Promise<void>
  onAdded: () => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function submit(playlistId?: string) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      if (playlistId) await add(playlistId)
      else await create(name, track.id)
      onAdded()
    } catch (cause) {
      setError(errorText(cause, '暂时无法添加歌曲'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal title="添加至歌单" className="centered-modal" onClose={onClose}>
      <p className="modal-subtitle">{track.title}</p>
      {loading && <Loading />}
      {!loading && playlists.length === 0 && <Empty title="还没有歌单" icon={<ListMusic size={23} />} />}
      <div className="chooser-list">
        {playlists.map((playlist) => {
          const exists = playlist.trackIds.includes(track.id)
          return (
            <button type="button" className="chooser-item" key={playlist.id} disabled={busy || exists} onClick={() => void submit(playlist.id)}>
              <ListMusic size={19} /><span>{playlist.name}</span>
              {exists ? <span className="membership"><Check size={16} />已添加</span> : <Plus size={18} />}
            </button>
          )
        })}
      </div>
      {error && <ErrorState message={error} />}
      {creating ? (
        <form className="inline-form" onSubmit={(event: FormEvent) => { event.preventDefault(); if (name.trim()) void submit() }}>
          <input autoFocus value={name} maxLength={80} required placeholder="歌单名称" aria-label="歌单名称" onChange={(event) => setName(event.target.value)} />
          <button type="submit" className="primary-button" disabled={busy || !name.trim()}>创建并添加</button>
        </form>
      ) : <button type="button" className="secondary-button" onClick={() => setCreating(true)}><Plus size={19} />新建歌单</button>}
    </Modal>
  )
}

export function useCollections() {
  const context = useContext(CollectionsContext)
  if (!context) throw new Error('CollectionsProvider is required')
  return context
}
