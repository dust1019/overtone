import { LayoutGrid, List } from 'lucide-react'
import { IconButton } from './ui'

export type CatalogView = 'list' | 'grid'

type SortProps = {
  descending: boolean
  onSort: () => void
  order: string
  sortLabel?: string
}

export function SortButton({ descending, onSort, order, sortLabel }: SortProps) {
  const label = descending ? '倒序' : '正序'
  const next = descending ? '正序' : '倒序'
  return <button type="button" className="catalog-sort-button" aria-label={sortLabel ?? `${order}，当前${label}，切换为${next}`} aria-description={`当前${label}，切换为${next}`} title={`${order} · 切换为${next}`} onClick={onSort}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={descending ? 'M7 5v14m-3-3 3 3 3-3m3-11h7m-7 4h5m-5 4h3' : 'M7 19V5m-3 3 3-3 3 3m3 3h7m-7 4h5m-5 4h3'} />
    </svg>
    <span>{label}</span>
  </button>
}

export function DisplayControls({ view, onView, ...sort }: SortProps & {
  view: CatalogView
  onView: (view: CatalogView) => void
}) {
  return <div className="catalog-display-controls">
    <SortButton {...sort} />
    <IconButton label={view === 'list' ? '切换为平铺' : '切换为列表'} className="catalog-view-toggle" onClick={() => onView(view === 'list' ? 'grid' : 'list')}>
      {view === 'list' ? <LayoutGrid size={17} /> : <List size={18} />}
    </IconButton>
  </div>
}

// Use the full filtered count, including rows on other pages.
export function catalogNumber(index: number, descendingTotal?: number) {
  return descendingTotal === undefined ? index + 1 : descendingTotal - index
}

export function orderedItems<T>(items: T[], descending: boolean) {
  return descending ? [...items].reverse() : items
}
