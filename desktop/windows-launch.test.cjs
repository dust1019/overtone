'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')
const { APP_ID, prepareWindowsLaunch } = require('./windows-launch.cjs')

const localAppData = 'C:\\Users\\Music Test\\AppData\\Local'
const starter = localAppData + '\\us.acekor.overtone.launcher\\overtone.exe'
const app = { getPath: name => name === 'desktop' ? 'C:\\Users\\Music Test\\OneDrive\\Desktop' : 'C:\\Users\\Music Test\\AppData\\Roaming' }

test('taskbar relaunch and its shortcut identity stay stable across payload versions and install roots', () => {
  const stamp = []
  const shell = {
    readShortcutLink: file => ({ target: /OneDrive/i.test(file) ? 'D:\\Other\\overtone.exe' : starter.toUpperCase() }),
    writeShortcutLink: (...args) => stamp.push(args),
  }
  const first = prepareWindowsLaunch({ app, shell, localAppData, isRegularFile: () => true, executable: 'D:\\Music Space\\overtone-1.8.11\\overtone.exe' })
  const updated = prepareWindowsLaunch({ app, shell, localAppData, isRegularFile: () => true, executable: 'E:\\New Folder\\overtone-1.8.12\\overtone.exe' })
  assert.deepEqual(first, updated)
  assert.equal(first.relaunchCommand, `"${starter}"`)
  assert.equal(first.appId, APP_ID)
  assert.equal(first.appIconPath, starter)
  assert.equal(first.relaunchDisplayName, 'overtone')
  assert.deepEqual(stamp, Array.from({ length: 2 }, () => [
    'C:\\Users\\Music Test\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\overtone.lnk',
    'update', { target: starter, appUserModelId: APP_ID },
  ]))
})

test('no shortcut writes for a portable build or a missing launcher', () => {
  const shell = { readShortcutLink() { throw Error('should not read a shortcut') } }
  assert.equal(prepareWindowsLaunch({ app, shell, localAppData, executable: 'D:\\portable\\electron.exe', isRegularFile: file => file === starter }), null)
  assert.equal(prepareWindowsLaunch({ app, shell, localAppData, executable: 'D:\\portable\\electron.exe', isRegularFile: file => file !== starter }), null)
})
