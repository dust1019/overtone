import { createRoot } from 'react-dom/client'
import { HashRouter } from 'react-router'
import { App } from './app'
import './style.css'
import './playlist.css'
import './overtone.css'
import './motion.css'
import './window-brand.css'
import './desktop-playing.css'
import './glass.css'
import './home.css'
import './android-theme.css'
import './theme.css'
import './login.css'
import './misans.css'
import { desktop, miniPlayer } from './windows'
import { TaskbarMiniPlayer } from './windows-taskbar'
import { isAndroid } from './platform'
import { initializeTheme } from './theme'

if (!miniPlayer) initializeTheme()
if (isAndroid) {
  // Keep pinch gestures from scaling the app viewport without limiting mobile browsers.
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
  if (viewport) viewport.content += ', maximum-scale=1.0, user-scalable=no'
}
if (desktop) {
  document.documentElement.classList.add('windows-shell')
  // Chromium's default image/link/selection drag can put a file on the Windows desktop.
  document.addEventListener('dragstart', event => event.preventDefault(), true)
}
if (miniPlayer) document.documentElement.classList.add('taskbar-player-window')

createRoot(document.getElementById('root')!).render(miniPlayer ? <TaskbarMiniPlayer /> : <HashRouter><App /></HashRouter>)
