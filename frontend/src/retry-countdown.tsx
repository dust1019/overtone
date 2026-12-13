import { useCallback, useEffect, useState } from 'react'
import { AlertCircle } from 'lucide-react'

export function useRetryCountdown() {
  const [deadline, setDeadline] = useState(0)
  const [seconds, setSeconds] = useState(0)
  const clear = useCallback(() => {
    setSeconds(0)
    setDeadline(0)
  }, [])

  useEffect(() => {
    if (!deadline) return
    function tick() {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      setSeconds(remaining)
      if (!remaining) window.clearInterval(timer)
    }
    const timer = window.setInterval(tick, 250)
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [deadline])

  return {
    seconds,
    started: Boolean(deadline),
    start(duration: number) {
      setSeconds(duration)
      setDeadline(Date.now() + duration * 1000)
    },
    clear,
  }
}

export function RetryCountdown({ seconds, started }: { seconds: number; started: boolean }) {
  const minutes = Math.floor(seconds / 60)
  const remainder = seconds % 60
  const duration = minutes ? `${minutes} 分钟${remainder ? ` ${remainder} 秒` : ''}` : `${seconds} 秒`
  return <>
    <span className="sr-only" role="status">
      {started && (seconds ? '尝试次数过多，请等待倒计时结束。' : '等待时间已结束，可以重试。')}
    </span>
    {seconds > 0 && <div className="error-state">
      <AlertCircle size={18} aria-hidden="true" />
      <span role="timer" aria-live="off">尝试次数过多，请在 {duration}后重试</span>
    </div>}
  </>
}
