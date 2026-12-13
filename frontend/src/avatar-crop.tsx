import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from 'react'
import { errorText } from './api'
import { ErrorState, Modal } from './ui'
import './avatar-crop.css'

const pixels = 512
const clamp = (n: number, low: number, high: number) => Math.max(low, Math.min(n, high))
type Point = { x: number; y: number }
type Crop = Point & { zoom: number }

function frame(image: HTMLImageElement, crop: Crop) {
  const side = Math.min(image.naturalWidth, image.naturalHeight) / crop.zoom
  return {
    x: clamp(crop.x, side / 2, image.naturalWidth - side / 2),
    y: clamp(crop.y, side / 2, image.naturalHeight - side / 2),
    side,
  }
}

export function AvatarCrop({ file, save, close }: { file: File; save: (encoded: string) => Promise<void>; close: () => void }) {
  const [image, setImage] = useState<HTMLImageElement>()
  const [crop, setCrop] = useState<Crop>({ x: 0, y: 0, zoom: 1 })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const canvas = useRef<HTMLCanvasElement>(null)
  const fingers = useRef(new Map<number, Point>())

  useEffect(() => {
    const url = URL.createObjectURL(file)
    const photo = new Image()
    photo.onload = () => {
      setCrop({ x: photo.naturalWidth / 2, y: photo.naturalHeight / 2, zoom: 1 })
      setImage(photo)
    }
    photo.onerror = () => setError('无法读取这张图片，请重新选择')
    photo.src = url
    return () => { photo.onload = null; photo.onerror = null; URL.revokeObjectURL(url) }
  }, [file])

  useLayoutEffect(() => {
    const context = canvas.current?.getContext('2d')
    if (!image || !context) return
    const { x, y, side } = frame(image, crop)
    context.clearRect(0, 0, pixels, pixels)
    context.imageSmoothingQuality = 'high'
    context.drawImage(image, x - side / 2, y - side / 2, side, side, 0, 0, pixels, pixels)
  }, [crop, image])

  function move(event: PointerEvent<HTMLCanvasElement>) {
    const pointers = fingers.current
    const previous = pointers.get(event.pointerId)
    if (!previous || !image || busy) return
    const next = { x: event.clientX, y: event.clientY }
    const other = [...pointers.entries()].find(([id]) => id !== event.pointerId)?.[1]
    pointers.set(event.pointerId, next)
    const bounds = event.currentTarget.getBoundingClientRect()
    const center = (p: Point) => other ? { x: (p.x + other.x) / 2, y: (p.y + other.y) / 2 } : p
    const distance = (p: Point) => other ? Math.hypot(p.x - other.x, p.y - other.y) : 1
    const before = center(previous), after = center(next)
    setCrop(last => {
      const source = frame(image, last)
      const zoom = clamp(last.zoom * distance(next) / Math.max(1, distance(previous)), 1, 4)
      const side = source.side * last.zoom / zoom
      const x = source.x + ((before.x - bounds.left) / bounds.width - .5) * source.side - ((after.x - bounds.left) / bounds.width - .5) * side
      const y = source.y + ((before.y - bounds.top) / bounds.height - .5) * source.side - ((after.y - bounds.top) / bounds.height - .5) * side
      return { ...frame(image, { x, y, zoom }), zoom }
    })
  }

  async function confirm() {
    if (!canvas.current || !image || busy) return
    setBusy(true)
    setError('')
    try {
      const encoded = canvas.current.toDataURL('image/png').split(',')[1]
      if (!encoded || encoded.length > Math.ceil(2 * 1024 * 1024 / 3) * 4) throw Error('头像生成失败，请重新选择')
      await save(encoded)
      close()
    } catch (cause) {
      setError(errorText(cause, '无法保存头像，请重试'))
      setBusy(false)
    }
  }

  return <Modal title="裁剪头像" className="avatar-crop" onClose={() => { if (!busy) close() }}>
    <p className="muted">拖动照片调整位置，缩放到合适大小。</p>
    <canvas ref={canvas} width={pixels} height={pixels} tabIndex={0} aria-label="圆形头像预览，可用方向键调整位置"
      onKeyDown={event => {
        const directions: Record<string, Point> = { ArrowLeft: { x: -1, y: 0 }, ArrowRight: { x: 1, y: 0 }, ArrowUp: { x: 0, y: -1 }, ArrowDown: { x: 0, y: 1 } }
        const direction = directions[event.key]
        if (!direction || !image || busy) return
        event.preventDefault()
        const source = frame(image, crop)
        setCrop({ ...frame(image, { x: source.x - direction.x * source.side / 40, y: source.y - direction.y * source.side / 40, zoom: crop.zoom }), zoom: crop.zoom })
      }}
      onPointerDown={event => {
        if (busy || fingers.current.size >= 2) return
        event.currentTarget.setPointerCapture(event.pointerId)
        fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      }} onPointerMove={move} onLostPointerCapture={event => fingers.current.delete(event.pointerId)} />
    <label className="avatar-zoom">缩放<input type="range" min="1" max="4" step=".01" value={crop.zoom} disabled={!image || busy}
      onChange={event => {
        if (!image) return
        const zoom = Number(event.target.value)
        setCrop({ ...frame(image, { ...crop, zoom }), zoom })
      }} /></label>
    {error && <ErrorState message={error} />}
    <div className="inline-actions">
      <button type="button" className="secondary-button" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="primary-button" disabled={busy || !image} onClick={() => void confirm()}>{busy ? '正在保存' : '保存头像'}</button>
    </div>
  </Modal>
}
