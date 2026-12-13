import { createContext, useContext } from 'react'
import { createPortal } from 'react-dom'
import { Cover } from './ui'

export const DetailBackdrop = createContext<HTMLDivElement | null>(null)

export function DetailArtwork({ src }: { src?: string }) {
  const layer = useContext(DetailBackdrop)
  if (!layer || !src) return null
  return createPortal(<Cover src={src} fallback={<></>} />, layer)
}
