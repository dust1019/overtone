'use strict'

const fs = require('node:fs')
const path = require('node:path').win32
const APP_ID = 'us.acekor.overtone'
const LAUNCHER_DIR = 'us.acekor.overtone.launcher'

function prepareWindowsLaunch({ app, shell, localAppData = process.env.LOCALAPPDATA,
  executable = process.execPath, isRegularFile = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() }) {
  if (!localAppData || !path.isAbsolute(localAppData) || !path.isAbsolute(executable)) return null
  const launcher = path.join(localAppData, LAUNCHER_DIR, 'overtone.exe')
  try {
    if (!isRegularFile(launcher) || !isRegularFile(path.join(path.dirname(executable), '.overtone-install.ini'))) return null
  } catch { return null }
  const shortcuts = [['desktop', 'overtone.lnk'], ['appData', 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'overtone.lnk']]
  for (const [knownFolder, ...segments] of shortcuts) {
    try {
      const shortcut = path.join(app.getPath(knownFolder), ...segments)
      const current = shell.readShortcutLink(shortcut)
      // Only stamp the links made by our installer. Never edit Windows' pinned links or foreign shortcuts.
      if (path.normalize(current.target).toLowerCase() === launcher.toLowerCase() && current.appUserModelId !== APP_ID) {
        shell.writeShortcutLink(shortcut, 'update', { target: launcher, appUserModelId: APP_ID })
      }
    } catch {} // redirected, deleted or unavailable shortcuts do not block launch
  }
  return { appId: APP_ID, appIconPath: launcher, appIconIndex: 0,
    relaunchCommand: `"${launcher}"`, relaunchDisplayName: 'overtone' }
}

module.exports = { APP_ID, prepareWindowsLaunch }
