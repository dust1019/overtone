import { useLayoutEffect, useRef, type RefObject } from 'react'

/** Fade the previous cover and caption over the new track in the same layout. */
export function useTrackCrossfade(panel: RefObject<HTMLElement | null>, song: string, open: boolean) {
  const previous = useRef<HTMLElement[]>([])
  useLayoutEffect(() => {
    const page = panel.current
    const before = previous.current
    const after = open && page ? Array.from(page.querySelectorAll<HTMLElement>('.playing-identity > .full-cover, .playing-caption h1, .playing-byline')) : []
    previous.current = after
    const preference = matchMedia('(prefers-reduced-motion: reduce)')
    if (!page || !before.length || preference.matches) return

    const timing = { duration: parseFloat(getComputedStyle(page).getPropertyValue('--motion-feedback')), easing: 'linear' }
    const fades: Animation[] = []
    const outgoing: HTMLElement[] = []
    for (const [index, current] of after.entries()) {
      const old = before[index]
      const parent = current.parentElement
      // Unchanged artwork stays in place. A detached keyed node still owns its decoded image.
      if (!old || old.isConnected || !parent || !current.offsetWidth || !current.offsetHeight) continue
      old.inert = true
      old.setAttribute('aria-hidden', 'true')
      Object.assign(old.style, {
        position: 'absolute', pointerEvents: 'none', margin: '0', left: current.offsetLeft + 'px', top: current.offsetTop + 'px',
        width: current.offsetWidth + 'px', height: current.offsetHeight + 'px', overflow: 'hidden', zIndex: '1',
      })
      parent.append(old)
      outgoing.push(old)
      fades.push(old.animate([{ opacity: 1 }, { opacity: 0 }], timing), current.animate([{ opacity: 0 }, { opacity: 1 }], timing))
    }
    if (!fades.length) return
    const stop = () => {
      for (const item of outgoing) item.remove()
      for (const animation of fades) animation.cancel()
      preference.removeEventListener('change', stop)
      window.removeEventListener('resize', stop)
    }
    preference.addEventListener('change', stop)
    window.addEventListener('resize', stop)
    void Promise.allSettled(fades.map(fade => fade.finished)).then(stop)
    return stop
  }, [song, open, panel])
}
