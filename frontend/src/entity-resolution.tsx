import { useCallback } from 'react'
import { Link, Navigate, useLocation, useParams } from 'react-router'
import { ApiError, api, errorText } from './api'
import { entityPath } from './metadata-links'
import { useResource } from './resources'
import { Empty, ErrorState, Loading } from './ui'

export function EntityResolutionPage() {
  const { kind } = useParams()
  const { search } = useLocation()
  const query = new URLSearchParams(search)
  const name = query.get('name')?.trim() ?? ''
  const artist = query.get('artist')?.trim() ?? ''
  const track = query.get('track') ?? ''
  const valid = Boolean(name && (kind === 'artists' || kind === 'albums'))
  const load = useCallback(async () => {
    if (kind !== 'artists' && kind !== 'albums') return undefined
    if (kind === 'albums' && track) {
      try {
        const local = await api.track(track)
        if (local.albumRef) return local.albumRef.id
      } catch (cause) {
        if (!(cause instanceof ApiError) || cause.status !== 404) throw cause
      }
    }
    if (kind === 'albums' && !artist) return undefined
    return (await api.matchEntity(kind, name, artist)).entity?.id
  }, [artist, kind, name, track])
  const local = useResource(load, valid)
  if (!valid || (kind !== 'artists' && kind !== 'albums')) return <Navigate to="/library" replace />
  if (local.value) return <Navigate to={entityPath(kind, local.value)} replace />
  const terms = new URLSearchParams({ q: [name, artist].filter(Boolean).join(' '), category: kind })
  return <section className="collection-page entity-page">
    <header className="page-heading"><h1>{name}</h1></header>
    {local.loading ? <Loading />
      : local.error ? <ErrorState message={errorText(local.error, '暂时无法读取 NAS 曲库')} retry={local.retry} />
        : <Empty title="NAS 暂未收录">
          <Link className="secondary-button" to={`/search?${terms}`}>在搜索中查找</Link>
        </Empty>}
  </section>
}
