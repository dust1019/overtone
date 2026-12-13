import type { ReactNode } from 'react'
import { catalogNumber, type CatalogView } from './catalog-display'
import { EntityLink } from './metadata-links'
import type { EntityKind, MusicEntity } from './model'
import { Cover } from './ui'

export function EntityGrid({ items, kind, source, view = 'grid', offset = 0, descendingTotal, action }: {
  items: MusicEntity[]
  kind: EntityKind
  source?: string
  view?: CatalogView
  offset?: number
  descendingTotal?: number
  action?: (entity: MusicEntity) => ReactNode
}) {
  return <ul className={`entity-grid ${kind === 'artists' ? 'artist-grid' : 'album-grid'}${view === 'list' ? ' entity-list' : ''}`}>
    {items.map((entity, index) => <li key={entity.id} className={action ? 'entity-card with-entity-action' : 'entity-card'}>
      {kind === 'albums' && <span className="catalog-number">{catalogNumber(offset + index, descendingTotal)}</span>}
      <EntityLink kind={kind} entity={entity} onlineSource={source} artist={entity.artist?.name} className="entity-card-identity">
        <Cover src={entity.artUrl} className={kind === 'artists' ? 'artist-avatar' : ''} />
        <strong title={entity.name}>{entity.name}</strong>
      </EntityLink>
      {entity.artist?.name && <EntityLink kind="artists" entity={entity.artist} onlineSource={source} className="entity-byline" />}
      {source && kind === 'albums' && entity.localEntity && <small className="nas-badge">NAS 专辑{entity.localEntity.trackCount !== undefined && ` · ${entity.localEntity.trackCount} 首`}</small>}
      <small>{[entity.year, entity.trackCount === undefined ? undefined : `${entity.trackCount} 首歌曲`, entity.albumCount === undefined ? undefined : `${entity.albumCount} 张专辑`].filter(Boolean).join(' · ')}</small>
      {action && <div className="entity-card-action">{action(entity)}</div>}
    </li>)}
  </ul>
}
