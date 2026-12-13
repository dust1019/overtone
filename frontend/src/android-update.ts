import { desktop } from './windows'
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, api, errorText } from './api'
import { APK_PATH, type Release } from './model'
import { isAndroid, native } from './platform'

type Installed = Awaited<ReturnType<typeof native.getAppVersion>>

function parseRelease(value: unknown): Release {
  if (!value || typeof value !== 'object' || !('versionName' in value) ||
      typeof value.versionName !== 'string' || !value.versionName.trim() ||
      !('versionCode' in value) || typeof value.versionCode !== 'number' ||
      !Number.isSafeInteger(value.versionCode) || value.versionCode <= 0 ||
      !('sha256' in value) || typeof value.sha256 !== 'string' || !/^[a-f\d]{64}$/i.test(value.sha256) ||
      !('publishedAt' in value) || typeof value.publishedAt !== 'string' || !('notes' in value) || typeof value.notes !== 'string') {
    throw new Error('发布版本清单无效')
  }
  return value as Release
}

export function useAndroidUpdate(offline: boolean) {
  const [installed, setInstalled] = useState<Installed>()
  const [release, setRelease] = useState<Release>()
  const [checking, setChecking] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const checkingNow = useRef(false)
  const installingNow = useRef(false)

  const check = useCallback(async () => {
    if ((!desktop && !isAndroid) || offline || checkingNow.current || installingNow.current) return
    checkingNow.current = true
    setChecking(true)
    setRelease(undefined)
    setError('')
    setMessage('正在检查更新')
    try {
      const current = await (desktop ?? native).getAppVersion()
      setInstalled(current)
      const manifest = desktop ? await desktop.checkUpdate() : await api.release()
      if (!manifest) { setMessage('暂无发布版本'); return }
      const published = parseRelease(manifest)
      setRelease(published)
      setMessage(published.versionCode > current.versionCode ? '发现新版本'
        : published.versionCode === current.versionCode ? '当前版本已是最新' : '已安装版本高于当前发布版本')
    } catch (cause) {
      setMessage('')
      if (cause instanceof ApiError && cause.status === 404) setMessage('暂无发布版本')
      else setError(errorText(cause, '暂时无法检查更新'))
    } finally {
      checkingNow.current = false
      setChecking(false)
    }
  }, [offline])

  useEffect(() => {
    if (!isAndroid && !desktop) return
    if (offline) {
      let active = true
      void (desktop ?? native).getAppVersion().then(value => { if (active) setInstalled(value) }).catch(() => {})
      return () => { active = false }
    }
    void check()
    const checkWhenVisible = () => {
      if (document.visibilityState === 'visible') void check()
    }
    window.addEventListener('focus', checkWhenVisible)
    document.addEventListener('visibilitychange', checkWhenVisible)
    return () => {
      window.removeEventListener('focus', checkWhenVisible)
      document.removeEventListener('visibilitychange', checkWhenVisible)
    }
  }, [check, offline])

  const available = !offline && !checking && !!release && !!installed && release.versionCode > installed.versionCode
  async function install() {
    if (!available || !release || checkingNow.current || installingNow.current) return
    installingNow.current = true
    setInstalling(true)
    setError('')
    try {
      if (desktop) await desktop.installUpdate(release.versionCode)
      else await native.installUpdate({ downloadPath: APK_PATH, sha256: release.sha256, versionCode: release.versionCode })
      setMessage('已打开系统安装程序')
    } catch (cause) {
      setError(errorText(cause, '暂时无法安装更新'))
    } finally {
      installingNow.current = false
      setInstalling(false)
    }
  }
  return { installed, release, checking, installing, message, error, available, check, install }
}

export type AndroidUpdate = ReturnType<typeof useAndroidUpdate>
