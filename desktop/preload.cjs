'use strict'

const { contextBridge, ipcRenderer } = require('electron')
const invoke = name => (...args) => ipcRenderer.invoke('overtone:' + name, ...args)
const listen = name => listener => {
  const channel = 'overtone:' + name
  const callback = (_event, ...args) => listener(...args)
  ipcRenderer.on(channel, callback)
  return () => ipcRenderer.removeListener(channel, callback)
}
if (process.isMainFrame && location.protocol === 'overtone:' && location.host === 'app') {
  if (location.pathname === '/mini-player.html' && process.platform === 'win32') {
    contextBridge.exposeInMainWorld('overtoneMiniPlayer', {
      getState: invoke('taskbar:get-state'), onState: listen('taskbar:state'), command: invoke('taskbar:command'),
      drag: invoke('taskbar:drag'),
    })
  } else if (location.pathname === '/') {
    const api = {}
    for (const name of [
      'getAppVersion', 'getSessionState', 'getConnectionState', 'signOut', 'setAppearance',
      'listOffline', 'openLocalFolder', 'setOfflineLimit', 'clearOffline', 'trackFinished', 'protect',
      'saveTrack', 'removeTrack', 'savePlaylist', 'removePlaylist', 'syncPlaylists', 'checkUpdate', 'installUpdate',
    ]) api[name] = invoke(name)
    api.onOfflineChanged = listen('offline-changed')
    if (process.platform === 'win32') api.taskbar = {
      setVisible: invoke('taskbar:set-visible'), getVisible: invoke('taskbar:get-visible'),
      getPlacement: invoke('taskbar:get-placement'), onPlacement: listen('taskbar:placement'),
      onVisibility: listen('taskbar:visibility'), publish: invoke('taskbar:publish'), onCommand: listen('taskbar:command'),
    }
    contextBridge.exposeInMainWorld('overtoneDesktop', api)
  }
}
