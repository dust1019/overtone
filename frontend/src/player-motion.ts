import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

export const reducedPlayerMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches

type MotionDuration = 'feedback' | 'enter' | 'exit' | 'player' | 'player-exit'

function motionOptions(element: Element, token: MotionDuration, entering = true): KeyframeAnimationOptions {
  const style = getComputedStyle(element)
  const value = style.getPropertyValue('--motion-' + token).trim()
  const duration = parseFloat(value) * (value.endsWith('ms') ? 1 : 1000)
  return {
    duration: Number.isFinite(duration) ? duration : 0,
    easing: style.getPropertyValue(entering ? '--motion-ease-out' : '--motion-ease-in').trim() || 'ease',
    fill: 'both',
  }
}

export function settleGesture(element: HTMLElement, from: string) {
  if (reducedPlayerMotion() || from === 'none') return
  const animation = element.animate([{ transform: from }, { transform: 'none' }], motionOptions(element, 'feedback'))
  const reduce = matchMedia('(prefers-reduced-motion: reduce)')
  const stop = () => animation.cancel()
  reduce.addEventListener('change', stop)
  animation.finished.then(stop, () => {}).finally(() => reduce.removeEventListener('change', stop))
  return animation
}

function visibleRect(element: Element | null) {
  if (!element?.isConnected) return
  const rect = element.getBoundingClientRect()
  if (rect.width && rect.height && rect.right > 0 && rect.bottom > 0 && rect.left < innerWidth && rect.top < innerHeight && getComputedStyle(element).visibility !== 'hidden') return rect
}

type PlayerFlight = { ghost?: HTMLElement; cancel: () => void; finish: () => void }

// Read the in-flight position before cancelling so an immediate reversal starts
// from the visible cover, even if a pointer has already moved the player.
export function usePlayerFlight(open: boolean, panel: RefObject<HTMLElement | null>, release: () => void, song: string) {
  const flight = useRef<PlayerFlight | undefined>(undefined)
  const settle = useCallback(() => flight.current?.finish(), [])
  useLayoutEffect(() => {
    const page = panel.current
    if (!page) return
    const previous = flight.current
    const opacity = previous ? getComputedStyle(page).opacity : open ? '0' : '1'
    const startTransform = getComputedStyle(page).transform
    const dragged = !open && Boolean(page.style.transform)
    const interrupted = previous && visibleRect(previous.ghost ?? null)
    previous?.cancel()
    // Desktop fades the whole surface in place. Only the touch sheet moves artwork.
    const touchPlayer = page.classList.contains('overtone-touch-player')
    const mini = touchPlayer ? document.querySelector<HTMLElement>('.playback-bar .player-cover-anchor') : null
    const full = touchPlayer ? page.querySelector<HTMLElement>('.full-cover') : null
    const start = interrupted ?? visibleRect(open ? mini : full)
    page.style.removeProperty('transform')
    const end = visibleRect(open ? full : mini)
    const reduce = matchMedia('(prefers-reduced-motion: reduce)')
    if (reduce.matches || !page.animate) {
      if (!open) release()
      return
    }
    const miniImage = mini?.querySelector('img')
    const fullImage = full?.querySelector('img')
    const image = [open ? miniImage : fullImage, open ? fullImage : miniImage].find(candidate => candidate?.complete && candidate.naturalWidth)
    const direct = mini?.closest<HTMLElement>('.playback-bar')?.dataset.playerEntry === 'panel'
    const shared = start && end && mini && full && image && !direct && !mini.querySelector('.cover-loading') && !full.querySelector('.cover-loading')
    const slide = touchPlayer && (shared || direct || dragged)
    const offset = Math.min(72, page.clientHeight * .12)
    const offscreen = 'translateY(' + (dragged ? page.clientHeight : offset) + 'px)'
    const fromTransform = !previous && open && slide ? offscreen : startTransform
    const endTransform = !open && slide ? offscreen : 'none'
    const options = motionOptions(page, shared || dragged ? open ? 'player' : 'player-exit' : direct && open ? 'enter' : open ? 'feedback' : 'exit', open)
    const remaining = previous ? open ? 1 - Number(opacity) : Number(opacity)
      : dragged ? 1 - Math.min(1, Math.max(0, new DOMMatrixReadOnly(startTransform).m42 / page.clientHeight)) : 1
    options.duration = Math.max(16, Number(options.duration) * remaining)
    const animations: Animation[] = []
    let ghost: HTMLImageElement | undefined
    let coverMotion: Animation | undefined
    let frame = 0
    const deadline = performance.now() + Number(options.duration)
    if (shared) {
      ghost = document.createElement('img')
      ghost.className = 'player-cover-flight'
      ghost.alt = ''
      ghost.setAttribute('aria-hidden', 'true')
      ghost.src = image.currentSrc || image.src
      Object.assign(ghost.style, { left: end.x + 'px', top: end.y + 'px', width: end.width + 'px', height: end.height + 'px', borderRadius: getComputedStyle(open ? full : mini).borderRadius })
      // Fullscreen elements own their top layer. Outside fullscreen the ghost
      // stays alongside the player to keep its opacity independent of the page.
      const host = document.fullscreenElement === page ? page : page.parentElement
      host?.append(ghost)
      mini.style.visibility = 'hidden'
      full.style.visibility = 'hidden'
      let goal = end
      function moveCover(from: DOMRect, to: DOMRect, duration: number) {
        if (!ghost) return
        coverMotion?.cancel()
        Object.assign(ghost.style, { left: to.x + 'px', top: to.y + 'px', width: to.width + 'px', height: to.height + 'px' })
        const transform = 'translate(' + (from.x - to.x) + 'px,' + (from.y - to.y) + 'px) scale(' + (from.width / to.width) + ',' + (from.height / to.height) + ')'
        coverMotion = ghost.animate([{ transform }, { transform: 'none' }], { ...options, duration })
        goal = to
      }
      moveCover(start, end, Number(options.duration))
      function trackDestination() {
        if (!ghost || !page || !full || !mini || !full.isConnected || !mini.isConnected) { finish(); return }
        const rect = (open ? full : mini).getBoundingClientRect()
        const surface = page.getBoundingClientRect()
        // Both measurements include the temporary sheet translation on entry.
        // The cover flies to the full player's resting viewport coordinates.
        const next = new DOMRect(rect.x - (open && slide ? surface.x : 0), rect.y - (open && slide ? surface.y : 0), rect.width, rect.height)
        if (!next.width || !next.height || next.right <= 0 || next.bottom <= 0 || next.left >= innerWidth || next.top >= innerHeight) { finish(); return }
        if (Math.max(Math.abs(goal.x - next.x), Math.abs(goal.y - next.y), Math.abs(goal.width - next.width), Math.abs(goal.height - next.height)) > 1) {
          moveCover(ghost.getBoundingClientRect(), next, Math.max(80, deadline - performance.now()))
        }
        frame = requestAnimationFrame(trackDestination)
      }
      frame = requestAnimationFrame(trackDestination)
    }
    const fade = page.animate([{ opacity, transform: fromTransform }, { opacity: open ? 1 : 0, transform: endTransform }], options)
    animations.push(fade)
    function cancel() {
      flight.current = undefined
      cancelAnimationFrame(frame)
      coverMotion?.cancel()
      reduce.removeEventListener('change', finish)
      window.removeEventListener('resize', finish)
      for (const item of animations) item.cancel()
      ghost?.remove()
      if (ghost) {
        mini?.style.removeProperty('visibility')
        full?.style.removeProperty('visibility')
      }
    }
    function finish() {
      cancel()
      if (!open) release()
    }
    flight.current = { ghost, cancel, finish }
    reduce.addEventListener('change', finish)
    window.addEventListener('resize', finish)
    async function finishTogether() {
      while (flight.current?.cancel === cancel) {
        const cover = coverMotion
        if (!cover || cover.playState === 'finished') { finish(); return }
        await cover.finished.catch(() => {})
      }
    }
    fade.finished.then(finishTogether, () => {})
  }, [open, panel, release])
  const previousSong = useRef(song)
  useLayoutEffect(() => {
    if (previousSong.current !== song) settle()
    previousSong.current = song
  }, [song, settle])
  useLayoutEffect(() => () => flight.current?.cancel(), [])
  return settle
}

export function useQueueMotion(open: boolean, mobile = false) {
  const [retained, setRetained] = useState(false)
  const ref = useRef<HTMLElement>(null)
  const running = useRef<Animation | undefined>(undefined)
  useLayoutEffect(() => {
    const queue = ref.current
    if (!open || !queue) return
    const scope = queue.closest('.playing-page') ?? queue.parentElement
    const original = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const toggle = [...(scope?.querySelectorAll<HTMLElement>('button[aria-label="播放队列"]') ?? [])].find(item => item.getClientRects().length)
    queue.querySelector<HTMLElement>('button[aria-label="关闭队列"]')?.focus({ preventScroll: true })
    return () => {
      const target = original?.matches('button[aria-label="播放队列"]') ? original : toggle
      if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true })
    }
  }, [open])
  useLayoutEffect(() => {
    const element = ref.current
    if (!element) return
    const previous = running.current
    const rest = mobile ? 'translateY(12px)' : 'translateX(16px)'
    const style = getComputedStyle(element)
    const first = previous ? { transform: style.transform, opacity: style.opacity } : { transform: open ? rest : 'none', opacity: open ? '0' : '1' }
    previous?.cancel()
    setRetained(open || !reducedPlayerMotion())
    if (reducedPlayerMotion() || !element.animate) {
      setRetained(open)
      return
    }
    const motion = element.animate([first, { transform: open ? 'none' : rest, opacity: open ? 1 : 0 }], motionOptions(element, open ? 'enter' : 'exit', open))
    running.current = motion
    const reduce = matchMedia('(prefers-reduced-motion: reduce)')
    const finish = () => {
      if (running.current !== motion) return
      running.current = undefined
      motion.cancel()
      setRetained(open)
    }
    reduce.addEventListener('change', finish)
    motion.finished.then(finish, () => {}).finally(() => reduce.removeEventListener('change', finish))
  }, [open, mobile])
  useLayoutEffect(() => () => running.current?.cancel(), [])
  return { ref, present: open || retained }
}
