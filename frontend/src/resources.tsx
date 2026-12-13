import { useEffect, useState, type ReactNode } from 'react'
import { LoaderCircle } from 'lucide-react'

// This resource follows its query identity and keeps the previous data during a refresh.
export function useResource<T>(load: () => Promise<T>, enabled = true, watch = true) {
  const [result, setResult] = useState<{ load: typeof load; value?: T; error?: unknown }>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    if (!enabled) return
    let active = true
    let generation = 0
    function run() {
      const current = ++generation
      setResult(previous => previous?.load === load && previous.value !== undefined ? { load, value: previous.value } : undefined)
      void load().then(value => {
        if (active && current === generation) setResult({ load, value })
      }, error => {
        if (active && current === generation) setResult(previous => ({ load, value: previous?.load === load ? previous.value : undefined, error }))
      })
    }
    run()
    if (watch) {
      window.addEventListener('mymusic:download', run)
      window.addEventListener('mymusic:track', run)
    }
    return () => {
      active = false
      window.removeEventListener('mymusic:download', run)
      window.removeEventListener('mymusic:track', run)
    }
  }, [load, enabled, attempt, watch])
  const current = enabled && result?.load === load ? result : undefined
  return { value: current?.value, error: current?.error, loading: enabled && current === undefined,
    retry: () => setAttempt(value => value + 1) }
}

export function ResourceSection({ network = false, count, unit, summary, loading, error, partial, retry, children, compact = false }: {
  network?: boolean; count: number; unit: string; summary?: string; loading?: boolean; error?: unknown; partial?: string; retry?: () => void; children?: ReactNode; compact?: boolean
}) {
  const title = network ? '网络资源' : 'NAS 资源'
  return <section className="resource-section" data-motion-arrival={!loading && !error ? true : undefined} aria-label={title} aria-busy={loading || undefined}>
    {(!compact || loading || error || (!count && !summary)) && <header className="resource-heading">
      {!compact && <h2>{title}</h2>}
      <span className="resource-status" role="status">
        {error ? <><span>加载失败</span>{retry && <button type="button" className="text-button" onClick={retry}>重试</button>}</>
          : loading ? <><LoaderCircle className="spin" size={15} aria-hidden="true" />加载中</>
            : summary ?? (count ? `${count} ${unit}` : '无结果')}
      </span>
    </header>}
    {partial && <p className="muted" role="status">{partial} {retry && <button className="text-button" type="button" onClick={retry}>重试未加载专辑</button>}</p>}
    {children}
  </section>
}
