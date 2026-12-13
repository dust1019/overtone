import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { audioPath, type PlayMode, type Track } from './model'

export type ConnectionRoute = 'lan' | 'wan'

export interface NativeConnection {
  revision: number
  active: ConnectionRoute
  status: ConnectionRoute | 'unavailable'
  routes: Record<ConnectionRoute, { url: string; status: 'unknown' | 'reachable' | 'unavailable'; latencyMs?: number }>
}

type NativeMode = 'shuffle' | 'sequential' | 'repeatOne'
type NativeAction = 'play' | 'pause' | 'toggle' | 'next' | 'previous' | 'seek' | 'volume' | 'mode' | 'stop' | 'jump'

interface NativeTrack {
  id: string
  title: string
  artist?: string
  artworkPath?: string
  streamPath: string
  source: 'local' | 'online'
  provider?: string
  mediaRevision?: string
  sizeBytes?: number
  durationMs?: number
  format?: string
  lossless?: boolean | null
}

export interface NativePlaybackState {
  trackId?: string
  streamPath?: string
  index: number
  queueOrder?: number[]
  queueIds?: string[]
  offlineOnly?: boolean
  playing: boolean
  buffering?: boolean
  playWhenReady?: boolean
  positionMs: number
  durationMs: number
  mode: NativeMode
  volume: number
  ended: boolean
  error?: string
}

export interface NativeOffline {
  tracks: NativeTrack[]
  usedBytes: number
  limitBytes: number
  limitGb: number
  playingOffline: boolean
}

interface MyMusicNativePlugin {
  setAppearance(options: { light: boolean }): Promise<void>
  request(options: { path: string; method: string; body?: unknown }): Promise<{ status: number; data: unknown }>
  readAsset(options: { path: string }): Promise<{ mime: string; base64: string }>
  getConnectionState(options?: { refresh?: boolean }): Promise<NativeConnection>
  getSessionState(): Promise<{ hasSession: boolean; userId?: string }>
  playQueue(options: { items: NativeTrack[]; startIndex: number; mode: NativeMode; positionMs?: number; offlineOnly?: boolean; playing?: boolean; preserve?: boolean }): Promise<void>
  control(options: { action: NativeAction; positionMs?: number; volume?: number; mode?: NativeMode }): Promise<void>
  getPlaybackState(): Promise<NativePlaybackState>
  listOffline(): Promise<NativeOffline>
  saveOffline(options: { trackId: string }): Promise<{ status: 'saved' | 'alreadySaved' }>
  removeOffline(options: { trackId: string }): Promise<void>
  setOfflineLimit(options: { gigabytes: number }): Promise<void>
  clearOffline(): Promise<void>
  getAppVersion(): Promise<{ versionCode: number; versionName: string }>
  installUpdate(options: { downloadPath: string; sha256: string; versionCode: number }): Promise<void>
  addListener(event: 'playbackState', listener: (state: NativePlaybackState) => void): Promise<PluginListenerHandle>
  addListener(event: 'offlineChanged' | 'navigateBack', listener: () => void): Promise<PluginListenerHandle>
}

export const isAndroid = Capacitor.getPlatform() === 'android'
export const MOBILE_TRACK_MEDIA = '(max-width: 760px), (pointer: coarse)'
export const native = registerPlugin<MyMusicNativePlugin>('MyMusicNative')

export function toNativeMode(mode: PlayMode): NativeMode {
  return mode === 'repeat-one' ? 'repeatOne' : mode
}

export function fromNativeMode(mode: NativeMode): PlayMode {
  return mode === 'repeatOne' ? 'repeat-one' : mode
}

export function toNativeTrack(track: Track): NativeTrack {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    artworkPath: track.artUrl?.startsWith('/') ? track.artUrl : undefined,
    streamPath: audioPath(track),
    source: track.source ? 'online' : 'local',
    provider: track.source,
    mediaRevision: track.mediaRevision,
    sizeBytes: track.size,
    durationMs: track.durationMs,
    format: track.format,
    lossless: track.lossless,
  }
}

export function fromOfflineTrack(track: NativeTrack): Track {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    artUrl: track.artworkPath,
    audioUrl: track.streamPath,
    mediaRevision: track.mediaRevision,
    size: track.sizeBytes,
    durationMs: track.durationMs,
    format: track.format,
    lossless: track.lossless,
    offline: true,
  }
}
