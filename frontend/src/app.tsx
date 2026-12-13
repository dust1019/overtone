import { EntityPage, LibraryPage } from './library-pages'
import { EntityResolutionPage } from './entity-resolution'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { ChevronLeft, Download, HardDrive, Heart, House, LibraryBig, ListMusic, PanelLeftClose, PanelLeftOpen, Search, UserRound } from 'lucide-react'
import { Link, Navigate, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router'
import { ApiError, api, errorText, isConnectionError, SESSION_REVOKED, setRequestAccount } from './api'
import { DetailBackdrop } from './detail-artwork'
import { DeviceCacheProvider } from './device-cache'
import { ConnectionSelector, WebConnectionProvider, WebConnectionStatus, type ConnectionProps } from './connection-selector'
import { CollectionsProvider } from './collections'
import { TrackNavigationProvider } from './metadata-links'
import { type UserProfile } from './model'
import { Home, RecentPage, MyPage, PlaylistPage, PlaylistsPage, SearchPage, TracksPage, OfflinePage } from './pages'
import { isAndroid, native, type NativeConnection } from './platform'
import { desktop, deviceLibraryName } from './windows'
import brandLockup from './assets/overtone-lockup.svg'
import brandMark from './assets/overtone-mark.svg'
import { PlaybackProvider, usePlayback } from './player'
import { useAndroidUpdate } from './android-update'
import { ThemeToggle } from './theme'
import { PlaybackBar, PlayingPage, useCompactPlayer } from './playback-ui'
import { usePageEntrance } from './page-motion'
import { DownloadProvider, DownloadsPage } from './downloads'
import { AppDownload, GlobalSearch, SidebarPlaylists } from './navigation'
import { Cover, ErrorState, ErrorToast, IconButton, Loading } from './ui'
import { LoginActivityPage } from './login-activity'
import { RetryCountdown, useRetryCountdown } from './retry-countdown'

type Session = 'loading' | 'signed-out' | 'online' | 'offline'

const offlineLink = { to: '/offline', label: deviceLibraryName, icon: desktop ? HardDrive : LibraryBig }
const nasDownloadsLink = { to: '/downloads', label: 'NAS 下载', icon: Download }
const desktopNav = [
  { to: '/', label: '首页', icon: House },
  { to: '/search', label: '搜索', icon: Search },
  { to: '/library', label: '曲库', icon: LibraryBig },
  { to: '/favorites', label: '收藏', icon: Heart },
]
const myLink = { to: '/me', label: '我的', icon: UserRound }
const mobileNav = [desktopNav[0]!, desktopNav[1]!, desktopNav[3]!, { to: '/playlists', label: '歌单', icon: ListMusic }, myLink]

function Wordmark({ compact = false }: { compact?: boolean }) {
  return compact
    ? <img className="overtone-logo" src={brandMark} alt="overtone" width={34} height={34} />
    : <img className="overtone-lockup" src={brandLockup} alt="overtone" width={141} height={34} />
}

function Login({ onLogin, connection, onConnection }: ConnectionProps & { onLogin: (user: UserProfile) => void }) {
  const [username, setUsername] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const countdown = useRetryCountdown()
  const activeRoute = connection?.active
  const route = useRef(activeRoute)
  const clearCountdown = countdown.clear

  useEffect(() => {
    if (!activeRoute) return
    if (route.current && route.current !== activeRoute) clearCountdown()
    route.current = activeRoute
  }, [activeRoute, clearCountdown])

  useEffect(() => {
    if (!isAndroid) return
    const back = native.addListener('navigateBack', () => {
      document.querySelector<HTMLDialogElement>('dialog[open]')?.dispatchEvent(new Event('cancel', { cancelable: true }))
    })
    return () => { void back.then(handle => handle.remove()).catch(() => undefined) }
  }, [])

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!username.trim() || busy || countdown.seconds) return
    const loginRoute = route.current
    setError('')
    countdown.clear()
    setBusy(true)
    try {
      const { user } = await api.login(username)
      onLogin(user)
    } catch (cause) {
      if (cause instanceof ApiError && cause.retryAfter) {
        if (!loginRoute || loginRoute === route.current) countdown.start(cause.retryAfter)
      } else setError(errorText(cause, '登录失败，请重试'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <main className="login-page">
      <div className="entry-actions">
        {isAndroid || desktop ? <ConnectionSelector connection={connection} onConnection={onConnection} /> : <WebConnectionStatus />}
        <ThemeToggle />
      </div>
      <div className="login-content">
        <h1 className="login-brand"><Wordmark /></h1>
        <form className="login-form" onSubmit={submit} aria-busy={busy}>
          <div className="login-field">
            <label htmlFor="login-username">用户名</label>
            <input id="login-username" value={username} maxLength={40} required autoComplete="username"
              placeholder="输入用户名" onChange={(event) => setUsername(event.target.value)} />
          </div>
          {error && <ErrorState message={error} />}
          <RetryCountdown {...countdown} />
          <button type="submit" className="primary-button" disabled={busy || countdown.seconds > 0}>{busy ? '登录中' : '登录'}</button>
        </form>
      </div>
    </main>
  )
}

function Navigation({ mobile, offline, user, compact = false, expand = () => {} }: { mobile?: boolean; offline: boolean; user?: UserProfile; compact?: boolean; expand?: () => void }) {
  const { pathname, state } = useLocation()
  const replacePlayer = state?.overtonePlayer === true
  const links = offline ? [offlineLink, myLink] : mobile ? mobileNav : [
    ...desktopNav.slice(0, 3),
    ...(desktop ? [offlineLink] : []),
    ...(user?.role === 'admin' && !desktop ? [nasDownloadsLink] : []),
    desktopNav[3]!,
  ]
  return (
    <nav aria-label={mobile ? '底部导航' : '侧栏导航'} className={mobile ? 'mobile-nav' : 'sidebar-nav'}>
      {links.map(({ to, label, icon: Icon }) => (
        <NavLink replace={replacePlayer} end={to === '/'} key={to} to={to === '/search' ? '/search' + (sessionStorage.getItem('mymusic:search') ?? '') : to} aria-label={label} title={label} className={({ isActive }) => `nav-link${(isActive || (mobile && to === '/me' && /^\/(library|downloads|offline|resolve)(\/|$)/.test(pathname) && !offline) || (to === '/search' && pathname.startsWith('/online/'))) ? ' is-active' : ''}${to === '/me' ? ' me-link' : ''}`}>
          {Icon !== Download && <Icon size={21} strokeWidth={1.75} />}
          <span>{label}</span>
          {Icon === Download && <Icon className="nav-download-icon" size={21} strokeWidth={1.75} />}
        </NavLink>
      ))}
      {!mobile && !offline && <><SidebarPlaylists compact={compact} expand={expand} />
        <NavLink replace={replacePlayer} className="nav-link me-link" to="/me" title="我的" aria-label="我的"><Cover className="overtone-account-avatar artist-avatar" src={user?.avatarUrl} /><span>{user?.username ?? '我的'}</span></NavLink></>}
    </nav>
  )
}

function AppShell({ user, offline, signOut, onProfile, connection, onConnection }: ConnectionProps & { user: UserProfile; offline: boolean; signOut: () => void; onProfile: (profile: UserProfile) => void }) {
  const navigate = useNavigate()
  const [showQueue, setShowQueue] = useState(false)
  const [showLyrics, setShowLyrics] = useState(false)
  const [detailBackdrop, setDetailBackdrop] = useState<HTMLDivElement | null>(null)
  const mobilePlayer = useCompactPlayer()
  const [compact, setCompact] = useState(() => localStorage.getItem('mymusic:compact-nav') === 'true')
  const position = useRef(new Map<string, number>())
  const content = useRef<HTMLDivElement>(null)
  const restoring = useRef<string | undefined>(undefined)
  const { pathname, search, hash, state } = useLocation()
  const showPlayer = state?.overtonePlayer === true
  const page = usePageEntrance(pathname)
  const scrollParams = new URLSearchParams(search)
  const routeKey = pathname + '?' + scrollParams
  useLayoutEffect(() => {
    const element = content.current
    restoring.current = undefined
    if (!element) return
    const saved = position.current.get(routeKey) ?? 0
    element.scrollTop = saved
    if (!saved || element.scrollTop >= saved - 1) return
    restoring.current = routeKey
    function finish() {
      if (restoring.current === routeKey) restoring.current = undefined
    }
    const observer = new ResizeObserver(() => {
      element.scrollTop = saved
      if (element.scrollTop >= saved - 1) {
        observer.disconnect()
        finish()
      }
    })
    observer.observe(element.querySelector('main') ?? element)
    const timeout = window.setTimeout(() => { observer.disconnect(); finish() }, 2500)
    return () => {
      window.clearTimeout(timeout)
      observer.disconnect()
      finish()
    }
  }, [routeKey])
  function toggleSidebar(value: boolean) {
    setCompact(value)
    localStorage.setItem('mymusic:compact-nav', String(value))
  }
  const androidUpdate = useAndroidUpdate(offline)
  useEffect(() => {
    if (!desktop || offline) return
    const bridge = desktop
    const sync = () => { void bridge.syncPlaylists().catch(() => {}) }
    sync()
    window.addEventListener('focus', sync)
    window.addEventListener('online', sync)
    window.addEventListener('overtone:playlist-change', sync)
    return () => {
      window.removeEventListener('focus', sync)
      window.removeEventListener('online', sync)
      window.removeEventListener('overtone:playlist-change', sync)
    }
  }, [offline, user.id])
  const playback = usePlayback()
  const [playbackNotice, setPlaybackNotice] = useState('')
  useEffect(() => {
    setPlaybackNotice(playback.error)
    if (!playback.error) return
    const timeout = window.setTimeout(() => setPlaybackNotice(''), 2800)
    return () => window.clearTimeout(timeout)
  }, [playback.error])
  const openPlayer = () => {
    if (showPlayer) return
    setShowLyrics(false)
    navigate({ pathname, search, hash }, { state: { ...state, overtonePlayer: true } })
  }
  const closePlayer = useCallback(() => {
    if (showPlayer) navigate(-1)
    else setShowQueue(false)
  }, [navigate, showPlayer])
  const previousPlayer = useRef(showPlayer)
  useLayoutEffect(() => {
    if (previousPlayer.current && !showPlayer) setShowQueue(false)
    previousPlayer.current = showPlayer
  }, [showPlayer])
  const playerOpen = Boolean(showPlayer && playback.track)
  const home = !offline && pathname === '/'
  const wideHome = !mobilePlayer && home && !playerOpen
  const androidHome = isAndroid && home
  const showDock = !isAndroid || Boolean(playback.nativePlaybackStarted && playback.track)
  useEffect(() => {
    if (showPlayer && !playback.track) closePlayer()
  }, [showPlayer, playback.track, closePlayer])
  const parent = pathname.startsWith('/library/albums/') ? '/library?tab=albums'
    : pathname.startsWith('/library/artists/') ? '/library?tab=artists'
    : pathname.startsWith('/online/') ? '/search' + (sessionStorage.getItem('mymusic:search') ?? '?scope=network')
    : pathname.startsWith('/resolve/') ? '/library'
    : pathname.startsWith('/playlists/') ? '/playlists'
    : ['/favorites', '/history', '/playlists', '/downloads', '/library', '/me/login-activity'].includes(pathname) ? '/me'
    : pathname === '/offline' && !offline ? '/library'
    : pathname === '/search' && new URLSearchParams(search).has('q') ? '/search'
    : pathname === '/recent' ? '/' : undefined
  const root = offline ? '/offline' : '/'
  const hasPreviousPage = Number(window.history.state?.idx) > 0
  const showBackButton = showPlayer || Boolean(parent) || (hasPreviousPage && pathname !== root)
  const goBack = useCallback(() => {
    const modal = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1)
    if (modal) { modal.dispatchEvent(new Event('cancel', { cancelable: true })); return }
    if (showQueue) { setShowQueue(false); return }
    if (showPlayer && mobilePlayer && showLyrics) { setShowLyrics(false); return }
    if (showPlayer) { closePlayer(); return }
    if (hasPreviousPage) navigate(-1)
    else if (pathname !== root || search) navigate(parent ?? root, { replace: true })
  }, [showPlayer, showQueue, mobilePlayer, showLyrics, closePlayer, hasPreviousPage, pathname, search, navigate, parent, root])
  useEffect(() => {
    if (!isAndroid) return
    const listener = native.addListener('navigateBack', goBack)
    return () => { void listener.then(handle => handle.remove()).catch(() => undefined) }
  }, [goBack])
  const searchFocusPending = useRef(false)
  useLayoutEffect(() => {
    if (!searchFocusPending.current || showPlayer) return
    searchFocusPending.current = false
    document.querySelector<HTMLInputElement>('#global-search, .unified-search input[name="q"]')?.focus()
  }, [pathname, showPlayer])
  useEffect(() => {
    if (isAndroid) return
    function keyboard(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null
      if (event.key.toLowerCase() === 'k' && (event.ctrlKey || event.metaKey) && !document.querySelector('dialog[open]')) {
        event.preventDefault()
        if (mobilePlayer && pathname !== '/search') {
          searchFocusPending.current = true
          navigate('/search' + (sessionStorage.getItem('mymusic:search') ?? ''), { replace: showPlayer })
        } else if (showPlayer) {
          searchFocusPending.current = true
          closePlayer()
        } else {
          setShowQueue(false)
          document.querySelector<HTMLInputElement>('#global-search, .unified-search input[name="q"]')?.focus()
        }
        return
      }
      if (target?.closest('input,textarea,select,button,[contenteditable],a') || document.querySelector('dialog[open]') || !playback.track) return
      if ([' ', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) event.preventDefault()
      if (event.code === 'Space') playback.toggle()
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') playback.skipTime(event.key === 'ArrowLeft' ? -5000 : 5000)
      if (event.key === 'ArrowUp' || event.key === 'ArrowDown') playback.setVolume(Math.max(0, Math.min(1, playback.volume + (event.key === 'ArrowUp' ? .05 : -.05))))
    }
    window.addEventListener('keydown', keyboard)
    return () => window.removeEventListener('keydown', keyboard)
  }, [closePlayer, mobilePlayer, navigate, pathname, playback, showPlayer])

  const connectionStatus = isAndroid || desktop ? <ConnectionSelector connection={connection} onConnection={onConnection} /> : <WebConnectionStatus />
  const playingPage = playback.track && <PlayingPage open={playerOpen} mobile={mobilePlayer} offline={offline} onClose={closePlayer}
    connectionStatus={mobilePlayer ? connectionStatus : undefined}
    showQueue={showQueue} setShowQueue={setShowQueue} showLyrics={showLyrics} setShowLyrics={setShowLyrics} notice={playbackNotice} />

  return (
    <div className={`app-layout${isAndroid ? ' android-layout' : ''}${isAndroid && showDock ? ' android-with-playback' : ''}${compact ? ' sidebar-compact' : ''}`}>
      <aside className="sidebar" inert={playerOpen && mobilePlayer}>
        <div className="sidebar-brand"><NavLink replace={showPlayer} className="wordmark" to={offline ? '/offline' : '/'} aria-label="overtone"><Wordmark compact={compact} /></NavLink>
          <IconButton label={compact ? '展开侧栏' : '折叠侧栏'} onClick={() => toggleSidebar(!compact)}>{compact ? <PanelLeftOpen size={19} /> : <PanelLeftClose size={19} />}</IconButton></div>
        <Navigation offline={offline} user={user} compact={compact} expand={() => toggleSidebar(false)} />
      </aside>
      <div className={`app-workspace${wideHome ? ' home-workspace' : ''}${androidHome ? ' android-home-workspace' : ''}`}>
        {(isAndroid || !mobilePlayer) && <div ref={setDetailBackdrop}
          className={`detail-backdrop ${isAndroid ? 'android-detail-backdrop' : 'desktop-detail-backdrop'}`} aria-hidden="true" />}
        <header className="app-header" inert={playerOpen && mobilePlayer}>
          {showBackButton && <IconButton label="返回上一页" className="navigation-back" onClick={goBack}>
            <ChevronLeft size={21} /><span>返回</span>
          </IconButton>}
          <NavLink replace={showPlayer} className="wordmark mobile-mark" to={offline ? '/offline' : '/'} aria-label="overtone"><Wordmark /></NavLink>
          {!isAndroid && !offline && (pathname !== '/search' || playerOpen) && <GlobalSearch showShortcut={wideHome} />}
          <div className="header-actions">
            {connectionStatus}
            <ThemeToggle />
            {!isAndroid && !desktop && <AppDownload />}
            {(isAndroid || desktop) && !offline && androidUpdate.available && <Link replace={showPlayer} className="update-link" to="/me">有可用更新</Link>}
          </div>
        </header>
        <div className="content-wrap" inert={playerOpen} ref={content} onScroll={event => { if (restoring.current !== routeKey) position.current.set(routeKey, event.currentTarget.scrollTop) }}>
          <main ref={page} className="app-content" id="main-content">
            <DetailBackdrop.Provider value={detailBackdrop}>
            {offline ? (
              <Routes>
                <Route path="/offline" element={<OfflinePage />} />
                <Route path="/me" element={<MyPage user={user} offline onProfile={onProfile} signOut={signOut} androidUpdate={androidUpdate} />} />
                <Route path="*" element={<Navigate to="/offline" replace />} />
              </Routes>
            ) : (
              <Routes>
                <Route path="/" element={<Home user={user} compact={mobilePlayer} />} />
                <Route path="/library" element={<LibraryPage />} />
                <Route path="/downloads" element={user.role === 'admin' ? <DownloadsPage /> : <Navigate to="/me" replace />} />
                <Route path="/library/:kind/:id" element={<EntityPage />} />
                <Route path="/online/:source/:kind/:id" element={<EntityPage />} />
                <Route path="/resolve/:kind" element={<EntityResolutionPage />} />
                <Route path="/search" element={<SearchPage />} />
                <Route path="/favorites" element={<TracksPage key={isAndroid ? search : undefined} title="收藏" kind="favorites" user={user} />} />
                <Route path="/recent" element={<RecentPage />} />
                <Route path="/history" element={<TracksPage title="播放记录" kind="history" />} />
                <Route path="/playlists" element={<PlaylistsPage />} />
                <Route path="/playlists/:id" element={<PlaylistPage key={pathname} user={user} />} />
                <Route path="/offline" element={isAndroid || desktop ? <OfflinePage /> : <Navigate to="/" replace />} />
                <Route path="/me" element={<MyPage user={user} onProfile={onProfile} signOut={signOut} androidUpdate={androidUpdate} />} />
                <Route path="/me/login-activity" element={user.role === 'admin' ? <LoginActivityPage /> : <Navigate to="/me" replace />} />
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            )}
            </DetailBackdrop.Provider>
          </main>
        </div>
        {!isAndroid && playingPage}
      </div>
      {isAndroid && playingPage}
      <footer className="bottom-shell" inert={playerOpen && mobilePlayer}>
        {showDock && <PlaybackBar compact={mobilePlayer} compactProgress={isAndroid && !playerOpen} offline={offline}
          showQueue={showQueue && !(showPlayer && mobilePlayer)} setShowQueue={setShowQueue} onExpand={openPlayer} />}
        <Navigation mobile offline={offline} />
      </footer>

      {!playerOpen && playbackNotice && <ErrorToast message={playbackNotice} />}
    </div>
  )
}

export function App() {
  const [session, setSession] = useState<Session>('loading')
  const [user, setUser] = useState<UserProfile>()
  const rememberUser = useCallback((profile: UserProfile) => {
    setRequestAccount(profile.id)
    setUser(profile)
    if (isAndroid || desktop) localStorage.setItem('mymusic:offline-user', JSON.stringify(profile))
  }, [])
  const signOut = useCallback(() => {
    setRequestAccount()
    if (isAndroid) void native.control({ action: 'stop' }).catch(() => {})
    setUser(undefined)
    localStorage.removeItem('mymusic:offline-user')
    setSession('signed-out')
  }, [])
  const [startupError, setStartupError] = useState('')
  const [connection, setConnection] = useState<NativeConnection>()
  const previousConnection = useRef<NativeConnection | undefined>(undefined)

  const checkSession = useCallback(async () => {
    try {
      const result = await api.session()
      setStartupError('')
      rememberUser(result.user)
      setSession('online')
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 401) {
        setStartupError('')
        signOut()
      } else if ((isAndroid || desktop) && isConnectionError(cause)) {
        try {
          const nativeSession = await (desktop ?? native).getSessionState()
          const profile = JSON.parse(localStorage.getItem('mymusic:offline-user') ?? 'null') as UserProfile | null
          if (!profile || !nativeSession.hasSession || profile.id !== nativeSession.userId) { signOut(); return }
          rememberUser(profile)
          setSession('offline')
        } catch { signOut() }
      } else {
        setStartupError(errorText(cause, '暂时无法连接 overtone'))
        setSession((previous) => previous === 'loading' ? 'signed-out' : previous)
      }
    }
  }, [rememberUser, signOut])

  useEffect(() => {
    const revoke = signOut
    void checkSession()
    window.addEventListener(SESSION_REVOKED, revoke)
    window.addEventListener('online', checkSession)
    window.addEventListener('focus', checkSession)
    if (isAndroid || desktop) window.addEventListener('offline', checkSession)
    return () => {
      window.removeEventListener(SESSION_REVOKED, revoke)
      window.removeEventListener('online', checkSession)
      window.removeEventListener('focus', checkSession)
      window.removeEventListener('offline', checkSession)
    }
  }, [checkSession, signOut])

  const updateConnection = useCallback((state: NativeConnection) => {
    const previous = previousConnection.current
    if (previous && previous.revision >= state.revision) return
    previousConnection.current = state
    setConnection(state)
    if (previous && (previous.status !== state.status || previous.active !== state.active)) void checkSession()
  }, [checkSession])

  useEffect(() => {
    if (!isAndroid && !desktop) return
    let active = true
    function poll(refresh: boolean) {
      void (desktop ? desktop.getConnectionState(refresh) : native.getConnectionState({ refresh })).then(state => {
        if (active) updateConnection(state)
      }).catch(() => undefined)
    }
    const foreground = () => { if (!document.hidden) poll(true) }
    poll(false)
    const timer = window.setInterval(() => { if (!document.hidden) poll(false) }, 5000)
    document.addEventListener('visibilitychange', foreground)
    return () => { active = false; clearInterval(timer); document.removeEventListener('visibilitychange', foreground) }
  }, [updateConnection])

  if (session === 'loading') return <main className="startup"><Loading /></main>
  const offline = session === 'offline'
  const screen = session === 'signed-out' || !user ? (
    <>
      <Login connection={connection} onConnection={updateConnection} onLogin={profile => { rememberUser(profile); setStartupError(''); setSession('online') }} />
      {startupError && <div className="startup-error"><ErrorState message={startupError} retry={() => void checkSession()} /></div>}
    </>
  ) : (
    <PlaybackProvider key={user.id} userId={user.id} offline={offline}>
      <CollectionsProvider offline={offline}>
        <DeviceCacheProvider>
          <DownloadProvider offline={offline} userId={user.id}>
            <TrackNavigationProvider>
              <AppShell user={user} connection={connection} onConnection={updateConnection} offline={offline} onProfile={rememberUser} signOut={signOut} />
            </TrackNavigationProvider>
          </DownloadProvider>
        </DeviceCacheProvider>
      </CollectionsProvider>
    </PlaybackProvider>
  )
  return isAndroid || desktop ? screen : <WebConnectionProvider authenticated={session === 'online'}>{screen}</WebConnectionProvider>
}
