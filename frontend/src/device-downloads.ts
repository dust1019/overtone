import { useEffect, useRef, useState } from 'react'
import { api, errorText } from './api'
import { isTrackCachedOnDevice, useDeviceCache } from './device-cache'
import { trackPath, type Download, type Track } from './model'

type NasSong = Pick<Track, 'id' | 'source'>
type DeviceRequest = NasSong & { localId?: string; mediaRevision?: string }
type Notify = (message: string, tone?: 'error') => void

export function downloadKey(source: string | undefined, id: string) {
  return JSON.stringify([source ?? '', id])
}

function indexedId(job?: Download) {
  return job?.status === 'downloaded' ? job.trackId : undefined
}

export function localDownloadId(track: Track, job?: Download) {
  return track.source ? track.localTrack?.id ?? track.localTrackId ?? indexedId(job) : track.id
}

export function browserDownloadPath(id: string) {
  return `${trackPath(id, 'audio')}?download=true`
}

function downloadInBrowser(id: string) {
  const link = document.createElement('a')
  link.href = browserDownloadPath(id)
  link.download = ''
  document.body.append(link)
  link.click()
  link.remove()
}

function requestStorage(onDevice: boolean) {
  return onDevice ? localStorage : sessionStorage
}

function restoreRequests(storageKey: string, onDevice: boolean) {
  const restored = new Map<string, DeviceRequest>()
  try {
    const saved: unknown = JSON.parse(requestStorage(onDevice).getItem(storageKey) ?? '[]')
    if (!Array.isArray(saved)) return restored
    for (const request of saved) {
      if (typeof request?.id !== 'string' || !request.id ||
          (request.source !== undefined && typeof request.source !== 'string') ||
          (request.localId !== undefined && typeof request.localId !== 'string') ||
          (request.mediaRevision !== undefined && typeof request.mediaRevision !== 'string') ||
          (!request.localId && !request.source)) continue
      restored.set(downloadKey(request.source, request.id), request)
    }
  } catch { /* The current session still works without a persisted handoff. */ }
  return restored
}

export function useDeviceDownloads({ userId, offline, jobs, jobsReady, submitNas, notify }: {
  userId: string; offline: boolean; jobs: ReadonlyMap<string, Download>; jobsReady: boolean;
  submitNas: (track: NasSong) => void; notify: Notify;
}) {
  const cache = useDeviceCache()
  const onDevice = cache.supported
  const storageKey = onDevice ? `overtone:search-device-downloads:${userId}` : `overtone:browser-downloads:${userId}`
  const [requests, setRequests] = useState(() => restoreRequests(storageKey, onDevice))
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set())
  const [visible, setVisible] = useState(() => !document.hidden)
  const current = useRef(requests)
  const nasRequested = useRef(new Set<string>())
  const saving = useRef(new Set<string>())
  const alive = useRef(false)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    if (onDevice) return
    const update = () => setVisible(!document.hidden)
    document.addEventListener('visibilitychange', update)
    return () => document.removeEventListener('visibilitychange', update)
  }, [onDevice])

  function remember(id: string, request?: DeviceRequest) {
    const next = new Map(current.current)
    if (request) next.set(id, request)
    else next.delete(id)
    current.current = next
    setRequests(next)
    try {
      const storage = requestStorage(onDevice)
      if (next.size) storage.setItem(storageKey, JSON.stringify([...next.values()]))
      else storage.removeItem(storageKey)
    } catch { /* The in-memory request can still complete. */ }
  }

  function start(track: Track) {
    const id = downloadKey(track.source, track.id)
    const job = jobs.get(id)
    const localId = localDownloadId(track, job)
    const pending = localId ? cache.pending.get(localId) : undefined
    if (offline || current.current.has(id) || (onDevice &&
        (isTrackCachedOnDevice(track, cache.tracks, localId) || (pending && !pending.error)))) return
    setFailed(previous => {
      if (!previous.has(id)) return previous
      const next = new Set(previous)
      next.delete(id)
      return next
    })
    remember(id, { id: track.id, source: track.source, localId,
      mediaRevision: track.source ? track.localTrack?.mediaRevision : track.mediaRevision })
    if (!localId && job?.stage !== 'retry') {
      nasRequested.current.add(id)
      submitNas(track)
    }
  }

  useEffect(() => {
    if (offline) return

    function finish(id: string, request: DeviceRequest, failed = false) {
      if (!alive.current || current.current.get(id) !== request) return
      nasRequested.current.delete(id)
      if (failed) setFailed(previous => new Set(previous).add(id))
      remember(id)
    }

    async function save(id: string, request: DeviceRequest, localId: string, cached?: Track) {
      try {
        if (cached && !request.mediaRevision) {
          const local = await api.track(localId)
          if (!alive.current || current.current.get(id) !== request) return
          if (local.mediaRevision && cached.mediaRevision === local.mediaRevision) {
            finish(id, request)
            return
          }
        }
        const result = await cache.saveTrack(localId)
        if (!alive.current) return
        notify(result === 'queued' ? '已加入本设备下载队列' : '已下载至本设备')
        finish(id, request)
      } catch (cause) {
        if (!alive.current) return
        notify(errorText(cause, '无法下载至本设备，可重试'), 'error')
        finish(id, request, true)
      } finally { saving.current.delete(id) }
    }

    for (const [id, request] of requests) {
      if (current.current.get(id) !== request || saving.current.has(id)) continue
      const job = jobs.get(id)
      const localId = request.localId ?? indexedId(job)
      if (!localId) {
        if (job?.status === 'failed' && job.stage !== 'retry') finish(id, request, true)
        else if (jobsReady && (!job || job.status === 'idle')) {
          if (!nasRequested.current.has(id)) {
            nasRequested.current.add(id)
            submitNas(request)
          } else {
            notify('暂时无法确认歌曲已入库，请重试', 'error')
            finish(id, request, true)
          }
        }
        continue
      }
      if (!onDevice) {
        // Deliver browser downloads to the tab that requested them when it is in view.
        if (!visible || document.hidden) continue
        downloadInBrowser(localId)
        finish(id, request)
        notify('已交给浏览器下载')
        continue
      }
      if (!cache.ready) continue
      const cached = cache.tracks.get(localId)
      const pending = cache.pending.get(localId)
      if ((request.mediaRevision && cached?.mediaRevision === request.mediaRevision) || (pending && !pending.error)) {
        finish(id, request)
        continue
      }
      saving.current.add(id)
      void save(id, request, localId, cached)
    }
  }, [cache, jobs, jobsReady, notify, offline, onDevice, requests, submitNas, visible])

  return { requests, failed, start, requested: (id: string) => current.current.has(id) }
}
