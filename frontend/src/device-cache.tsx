import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { DownloadCloud } from 'lucide-react'
import { type Track } from './model'
import { fromOfflineTrack, isAndroid, native } from './platform'
import { desktop, type OfflineLibrary } from './windows'

export type DeviceCachePending = Partial<OfflineLibrary['pending'][number]>
export type DeviceSaveResult = 'saved' | 'alreadySaved' | 'queued'

interface CacheSnapshot {
  tracks: ReadonlyMap<string, Track>
  pending: ReadonlyMap<string, DeviceCachePending>
}

interface DeviceCache extends CacheSnapshot {
  supported: boolean
  ready: boolean
  saveTrack: (id: string) => Promise<DeviceSaveResult>
}

const emptySnapshot: CacheSnapshot = { tracks: new Map(), pending: new Map() }
const supported = Boolean(desktop) || isAndroid
const DeviceCacheContext = createContext<DeviceCache>({
  ...emptySnapshot, supported: false, ready: true,
  saveTrack: async () => { throw new Error('此平台无法下载至本设备') },
})

async function readCache(): Promise<CacheSnapshot> {
  if (desktop) {
    const state = await desktop.listOffline()
    return { tracks: new Map(state.tracks.map(track => [track.id, track])),
      pending: new Map(state.pending.map(track => [track.id, track])) }
  }
  const state = await native.listOffline()
  return { tracks: new Map(state.tracks.map(track => [track.id, fromOfflineTrack(track)])), pending: emptySnapshot.pending }
}

export function DeviceCacheProvider({ children }: { children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<CacheSnapshot>()
  const [requested, setRequested] = useState<ReadonlySet<string>>(new Set())
  const latest = useRef<CacheSnapshot | undefined>(undefined)
  const update = useRef<(() => Promise<CacheSnapshot | undefined>) | undefined>(undefined)
  const saving = useRef(new Map<string, Promise<DeviceSaveResult>>())

  useEffect(() => {
    if (!supported) return
    let active = true
    let requested = false
    let reading: Promise<CacheSnapshot | undefined> | undefined
    function refresh() {
      if (!active) return Promise.resolve(undefined)
      requested = true
      reading ??= (async () => {
        let result: CacheSnapshot | undefined
        while (active && requested) {
          requested = false
          result = await readCache().catch(() => undefined)
          if (!active) return undefined
          if (result) latest.current = result
          setSnapshot(latest.current ?? emptySnapshot)
        }
        return result
      })().finally(() => {
        reading = undefined
        if (active && requested) void refresh()
      })
      return reading
    }
    update.current = refresh
    const onChanged = () => { void refresh() }
    const stopDesktop = desktop?.onOfflineChanged?.(onChanged)
    const nativeListener = !desktop ? native.addListener('offlineChanged', onChanged).catch(() => undefined) : undefined
    window.addEventListener('focus', onChanged)
    window.addEventListener('online', onChanged)
    void refresh()
    return () => {
      active = false
      update.current = undefined
      saving.current.clear()
      stopDesktop?.()
      void nativeListener?.then(handle => handle?.remove()).catch(() => undefined)
      window.removeEventListener('focus', onChanged)
      window.removeEventListener('online', onChanged)
    }
  }, [])

  const saveTrack = useCallback((id: string): Promise<DeviceSaveResult> => {
    const refresh = update.current
    if (!id || !refresh) return Promise.reject(new Error('暂时无法下载至本设备'))
    const existing = saving.current.get(id)
    if (existing) return existing
    const previous = latest.current?.tracks.get(id)
    const operation = Promise.resolve().then(async (): Promise<DeviceSaveResult> => {
      if (update.current !== refresh) throw new Error('账号已切换')
      if (desktop) {
        await desktop.saveTrack(id)
        const present = (await refresh())?.tracks.get(id)
        if (update.current !== refresh) throw new Error('账号已切换')
        if (!present) return 'queued'
        return previous && previous.mediaRevision === present.mediaRevision ? 'alreadySaved' : 'saved'
      }
      const { status } = await native.saveOffline({ trackId: id })
      await refresh()
      if (update.current !== refresh) throw new Error('账号已切换')
      return status
    }).finally(() => {
      if (saving.current.get(id) !== operation) return
      saving.current.delete(id)
      if (update.current === refresh) setRequested(new Set(saving.current.keys()))
    })
    saving.current.set(id, operation)
    setRequested(new Set(saving.current.keys()))
    return operation
  }, [])

  const value = useMemo<DeviceCache>(() => {
    const state = snapshot ?? emptySnapshot
    const ready = !supported || Boolean(snapshot)
    if (!requested.size) return { ...state, supported, ready, saveTrack }
    const pending = new Map(state.pending)
    for (const id of requested) pending.set(id, { ...pending.get(id), id, error: undefined })
    return { ...state, supported, ready, pending, saveTrack }
  }, [snapshot, requested, saveTrack])

  return <DeviceCacheContext.Provider value={value}>{children}</DeviceCacheContext.Provider>
}

export function useDeviceCache() {
  return useContext(DeviceCacheContext)
}

export function isTrackCachedOnDevice(track: Track, tracks: ReadonlyMap<string, Track>, localId?: string) {
  if (track.offline) return true
  const id = localId ?? track.localTrack?.id ?? (track.source ? track.localTrackId : track.id)
  if (!id) return false
  const local = track.localTrack?.id === id ? track.localTrack : undefined
  if (local?.offline) return true
  const cached = tracks.get(id)
  const revision = local?.mediaRevision ?? track.mediaRevision
  return Boolean(cached && (!revision || cached.mediaRevision === revision))
}

export function DeviceCacheBadge({ track, localId }: { track: Track; localId?: string }) {
  const { tracks } = useDeviceCache()
  if (!isTrackCachedOnDevice(track, tracks, localId)) return null
  return <span className="offline-status" title="已缓存到此设备" role="img" aria-label="已缓存到此设备">
    <DownloadCloud size={16} aria-hidden="true" />
  </span>
}
