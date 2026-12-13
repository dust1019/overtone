import { useLayoutEffect, type RefObject } from 'react'

type SurfaceGroup = 'panel' | 'toast'
const generations: Record<SurfaceGroup, number> = { panel: 0, toast: 0 }
const exits: Partial<Record<SurfaceGroup, HTMLElement>> = {}

// Let React commit the action and release focus immediately. After unmount, the
// retired surface can finish its last visual frames in a non-interactive layer.
export function surfaceMotion(element: HTMLElement, group: SurfaceGroup) {
  exits[group]?.remove()
  generations[group]++
  return () => {
    const generation = generations[group]
    const topDialog = [...document.querySelectorAll('dialog[open]')].at(-1)
    if (group === 'panel' && topDialog && topDialog !== element) return
    if (document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const host = element.parentElement?.closest<HTMLElement>('dialog[open], :fullscreen, .playing-page, .app-layout') ?? document.body
    const bounds = element.getBoundingClientRect()
    if (!bounds.width || !bounds.height) return
    const style = getComputedStyle(element)
    const opacity = style.opacity
    const backdrop = element.matches(':modal')
    const exitY = style.getPropertyValue('--surface-exit-y')
    const exitScale = style.getPropertyValue('--surface-exit-scale')
    queueMicrotask(() => {
      // A replacement, route change, or development effect replay supersedes exit.
      if (generation !== generations[group] || !host.isConnected || element.isConnected || document.hidden) return
      const layer = document.createElement('div')
      layer.className = 'motion-exit-layer'
      layer.inert = true
      layer.setAttribute('aria-hidden', 'true')
      if (backdrop) {
        const shade = document.createElement('div')
        shade.className = 'motion-exit-backdrop'
        layer.append(shade)
      }
      element.classList.add('motion-exit-surface')
      element.style.setProperty('--surface-opacity', opacity)
      element.style.setProperty('--surface-exit-y', exitY || '0px')
      element.style.setProperty('--surface-exit-scale', exitScale || '1')
      Object.assign(element.style, {
        position: 'fixed', inset: 'auto', margin: '0', left: bounds.left + 'px', top: bounds.top + 'px',
        width: bounds.width + 'px', height: bounds.height + 'px', transform: 'none',
      })
      // Duplicated document IDs, autofocus and form names must belong to live UI.
      for (const field of element.querySelectorAll('[id], [autofocus], [name], [form]')) {
        for (const attribute of ['id', 'autofocus', 'name', 'form']) field.removeAttribute(attribute)
      }
      layer.append(element)
      host.append(layer)
      exits[group] = layer
      void Promise.allSettled(element.getAnimations().map(animation => animation.finished)).then(() => {
        layer.remove()
        if (exits[group] === layer) delete exits[group]
      })
    })
  }
}

export function useToastMotion(ref: RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    if (ref.current) return surfaceMotion(ref.current, 'toast')
  }, [ref])
}
