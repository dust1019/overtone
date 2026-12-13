import { useLayoutEffect, useRef } from 'react'
import { useNavigationType } from 'react-router'
import { isAndroid } from './platform'

function isDetail(path: string) {
  return /^\/(library|online|resolve|playlists)\//.test(path)
}

// The scrolling container, search form and playback controls keep their identity.
export function usePageEntrance(pathname: string) {
  const page = useRef<HTMLElement>(null)
  const previous = useRef({ pathname, index: Number(window.history.state?.idx ?? 0) })
  const action = useNavigationType()

  useLayoutEffect(() => {
    const from = previous.current
    const index = Number(window.history.state?.idx ?? 0)
    previous.current = { pathname, index }
    const element = page.current
    const preference = matchMedia('(prefers-reduced-motion: reduce)')
    if (from.pathname === pathname || !element?.animate || preference.matches) return

    const isReturn = (action === 'POP' && index < from.index) || (action === 'REPLACE' && isDetail(from.pathname) && !isDetail(pathname))
    const compact = isAndroid || matchMedia('(max-width: 760px)').matches
    const detailTransition = compact && (isReturn ? isDetail(from.pathname) : isDetail(pathname))
    const style = getComputedStyle(element)
    const firstFrame: Keyframe = { opacity: 0 }
    const lastFrame: Keyframe = { opacity: 1 }
    if (detailTransition) {
      const distance = style.getPropertyValue('--motion-detail-distance').trim()
      firstFrame.transform = `translateX(${isReturn ? '-' : ''}${distance})`
      lastFrame.transform = 'translateX(0)'
      firstFrame.easing = style.getPropertyValue('--motion-ease-out').trim()
    }
    const animation = element.animate([firstFrame, lastFrame], {
      duration: parseFloat(style.getPropertyValue('--motion-feedback')),
    })
    const stop = () => animation.cancel()
    preference.addEventListener('change', stop)
    window.addEventListener('resize', stop)
    return () => {
      preference.removeEventListener('change', stop)
      window.removeEventListener('resize', stop)
      stop()
    }
  }, [pathname, action])

  return page
}
