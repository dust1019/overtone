import { useSyncExternalStore } from 'react'
import { Moon, Sun } from 'lucide-react'
import { isAndroid, native } from './platform'
import { desktop } from './windows'
import { IconButton } from './ui'

type Theme = 'dark' | 'light'
const storageKey = isAndroid ? 'mymusic:android-theme' : 'mymusic:theme'
const backgrounds = { dark: '#101012', light: '#f3f2ef' } satisfies Record<Theme, string>
const listeners = new Set<() => void>()
let theme: Theme = 'dark'

function applyTheme(value: Theme) {
  theme = value
  document.documentElement.dataset.theme = value
  if (isAndroid) document.documentElement.dataset.androidTheme = value
  document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')?.setAttribute('content', backgrounds[value])
  if (isAndroid) void native.setAppearance({ light: value === 'light' }).catch(() => undefined)
  else void desktop?.setAppearance?.(value === 'light').catch(() => undefined)
  listeners.forEach(listener => listener())
}

export function initializeTheme() {
  let saved: string | null = null
  try { saved = localStorage.getItem(storageKey) } catch { /* the default can still be applied */ }
  applyTheme(saved === 'light' ? 'light' : 'dark')
}

const getTheme = () => theme
function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function ThemeToggle() {
  const light = useSyncExternalStore(subscribe, getTheme) === 'light'
  const Icon = light ? Moon : Sun
  return <IconButton label="柔白主题" title={light ? '切换为黑色主题' : '切换为柔白主题'} aria-pressed={light}
    className="theme-toggle" onClick={() => {
      const next = light ? 'dark' : 'light'
      try { localStorage.setItem(storageKey, next) } catch { /* still switch for this session */ }
      applyTheme(next)
    }}>
    <Icon size={20} aria-hidden="true" />
  </IconButton>
}
