import type { NativeConnection } from './platform'
import type { Release, Track } from './model'

export interface OfflineLibrary {
  storagePath?: string
  tracks: Track[]
  usedBytes: number
  limitBytes: number
  limitGb: number
  playingOffline: boolean
  pinnedIds: string[]
  pending: { id: string; title: string; received: number; total: number; error?: string }[]
  playlists: { id: string; name: string; trackIds: string[] }[]
}

export type TaskbarAction = 'previous' | 'toggle' | 'next' | 'favorite'
export type TaskbarDrag = 'start' | 'move' | 'end' | 'cancel' | 'left' | 'right'
export interface TaskbarState {
  key: string
  title: string
  artist: string
  artUrl: string
  playing: boolean
  pending: boolean
  online: boolean
  mediaSource: 'nas' | 'network' | 'local' | ''
  lossless: boolean
  favorite: boolean
  canFavorite: boolean
}

interface TaskbarBridge {
  getVisible(): Promise<boolean>
  setVisible(visible: boolean): Promise<boolean>
  onVisibility(callback: (visible: boolean) => void): () => void
  getPlacement(): Promise<boolean>
  onPlacement(callback: (placed: boolean) => void): () => void
  publish(state: TaskbarState | null): Promise<void>
  onCommand(callback: (action: TaskbarAction, key: string) => void): () => void
}

interface MiniPlayerBridge {
  getState(): Promise<TaskbarState | null>
  onState(callback: (state: TaskbarState | null) => void): () => void
  command(action: TaskbarAction | 'restore', key?: string): Promise<void>
  drag(phase: TaskbarDrag): Promise<void>
}

interface WindowsBridge {
  taskbar?: TaskbarBridge
  getConnectionState(refresh?: boolean): Promise<NativeConnection>
  getSessionState(): Promise<{ hasSession: boolean; userId?: string }>
  setAppearance?(light: boolean): Promise<void>
  signOut(): Promise<void>
  getAppVersion(): Promise<{ versionCode: number; versionName: string }>
  checkUpdate(): Promise<Release | null>
  installUpdate(versionCode: number): Promise<void>
  listOffline(): Promise<OfflineLibrary>
  openLocalFolder(): Promise<void>
  setOfflineLimit(gb: number): Promise<void>
  clearOffline(): Promise<void>
  saveTrack(id: string): Promise<void>
  removeTrack(id: string): Promise<void>
  savePlaylist(id: string): Promise<void>
  removePlaylist(id: string): Promise<void>
  syncPlaylists(): Promise<void>
  trackFinished(track: Track): Promise<void>
  protect(track: Track | null): Promise<void>
  onOfflineChanged(callback: () => void): () => void
}
declare global {
  interface Window { overtoneDesktop?: WindowsBridge; overtoneMiniPlayer?: MiniPlayerBridge }
}
export const desktop = window.overtoneDesktop
export const miniPlayer = window.overtoneMiniPlayer
export const deviceLibraryName = desktop ? '本地' : '离线曲库'
