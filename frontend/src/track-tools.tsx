import { isAndroid } from './platform'
import { Trash2 } from 'lucide-react'
import { useEffect, useRef, useState, type ComponentProps, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { api, errorText } from './api'
import { useCollections } from './collections'
import { formatTime, type Source, type Track } from './model'
import { usePlayback } from './player'
import { CollectionMenu, SongActionItems } from './song-actions'
import { Cover, ErrorState, Modal, TrackRow, TrackQuality } from './ui'

export function PlayingTitle({ track, playing = false }: { track: Track; playing?: boolean }) {
  const [info, setInfo] = useState<{ format?: string; bitrate?: number; sampleRate?: number; bitDepth?: number }>()
  useEffect(() => {
    setInfo(undefined)
    if (track.offline || (track.source && !playing)) return
    let active = true
    const load = track.source ? api.previewTechnical(track.id, track.source) : api.technical(track.id)
    void load.then(value => { if (active) setInfo(value) }).catch(() => {})
    return () => { active = false }
  }, [track.id, track.source, track.offline, track.source ? playing : false])
  const lossless = track.source && playing ? ['flac', 'alac', 'ape'].includes(info?.format ?? '') : track.lossless
  const tuning = [
    info?.sampleRate ? `${info.sampleRate / 1000} kHz` : null,
    info?.bitDepth ? `${info.bitDepth} bit` : null,
  ].filter(Boolean).join(' · ')
  return <>
    <div className="playing-title">
      <h1 title={track.title}>{track.title}</h1>
      <TrackQuality nas={track.nas} lossless={lossless} />
    </div>
    {tuning && <p className="technical-info">{tuning}</p>}
  </>
}

export function LyricEditor({ track, close }: { track: Track; close: () => void }) {
  const { notify } = useCollections()
  const { replaceTrack } = usePlayback()
  const [lyrics, setLyrics] = useState<string>()
  const [keyword, setKeyword] = useState(`${track.title} ${track.artist ?? ''}`.trim())
  const [sources, setSources] = useState<Source[]>([])
  const [source, setSource] = useState('')
  const [results, setResults] = useState<Track[]>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError('')
    try { await action() } catch (cause) { setError(errorText(cause, '操作失败')) } finally { setBusy(false) }
  }
  useEffect(() => {
    let active = true
    void api.sources().then(value => {
      if (active) { setSources(value.sources); setSource(value.sources[0]?.id ?? '') }
    }).catch(cause => { if (active) setError(errorText(cause, '暂时无法载入音乐源')) })
    return () => { active = false }
  }, [])
  function apply(updated: Track, message: string) {
    replaceTrack(updated)
    window.dispatchEvent(new CustomEvent('mymusic:track', { detail: updated }))
    notify(message)
    close()
  }
  function save(event: FormEvent) {
    event.preventDefault()
    void run(async () => {
      apply(await api.editTrack(track.id, { lyrics }), '歌词已保存')
    })
  }
  return <Modal title="歌词" onClose={close}>
    <p className="modal-subtitle">{track.title} · {formatTime(track.durationMs)}</p>
    <form className="edit-form" onSubmit={save}>
        <label>LRC 或纯文本<textarea rows={5} value={lyrics ?? ''} maxLength={100_000} onChange={event => setLyrics(event.target.value)} /></label>
        <label>导入歌词文件<input type="file" accept=".lrc,.txt,text/plain" onChange={event => {
          const file = event.target.files?.[0]
          if (file) void run(async () => {
            if (file.size > 300000) throw Error('歌词文件过大')
            const bytes = await file.arrayBuffer()
            let content
            try { content = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
            catch { content = new TextDecoder('gb18030').decode(bytes) }
            if (content.length > 100000) throw Error('歌词文件过大')
            setLyrics(content)
          })
        }} /></label>
      <button className="primary-button" disabled={busy || lyrics === undefined}>保存</button>
    </form>
    <form className="edit-form" onSubmit={event => { event.preventDefault(); void run(async () => setResults((await api.search(keyword.trim(), source, 1)).tracks)) }}>
      <label>匹配关键词<input required value={keyword} onChange={event => setKeyword(event.target.value)} /></label>
      {sources.length > 0 && <label>音乐源<select value={source} onChange={event => setSource(event.target.value)}>{sources.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>}
      <button className="secondary-button" disabled={busy || !source || !keyword.trim()}>搜索匹配</button>
      {results?.length === 0 && <p className="muted">没有匹配结果</p>}
      {results?.slice(0, 12).map(song => <button key={song.id} className="chooser-item" type="button" disabled={busy} onClick={() => {
        const sourceId = song.source ?? source
        void run(async () => apply(await api.matchTrack(track.id, 'lyrics', { id: song.id, source: sourceId }), '歌词已匹配'))
      }}><Cover src={song.artUrl} /><span>{song.title} · {song.artist}</span></button>)}
    </form>
    {error && <ErrorState message={error} />}
  </Modal>
}


export function LibraryTrackRow({ editTarget, onDeleteOffline, ...props }: ComponentProps<typeof TrackRow> & {
  editTarget?: Track
  onDeleteOffline?: (trigger: HTMLElement) => void
}) {
  const [actionTrigger, setActionTrigger] = useState<HTMLElement>()
  const [editTrigger, setEditTrigger] = useState<HTMLElement>()
  const menuTrigger = useRef<HTMLSpanElement>(null)
  const { track, offline } = props
  const editable = offline ? undefined : editTarget

  function closeActions(restoreFocus = true) {
    setActionTrigger(undefined)
    if (restoreFocus) actionTrigger?.focus({ preventScroll: true })
  }

  function closeEditor() {
    setEditTrigger(undefined)
    if (editTrigger) requestAnimationFrame(() => { if (editTrigger.isConnected) editTrigger.focus({ preventScroll: true }) })
  }

  const songMenu = !isAndroid && <span ref={menuTrigger} className="track-row-menu">
    <CollectionMenu label={`${track.title} 更多操作`}>{(close, trigger) =>
      <SongActionItems track={track} offline={offline} close={close} trigger={trigger} menu onEdit={editable ? () => setEditTrigger(trigger) : undefined} />
    }</CollectionMenu>
  </span>

  return <>
    <TrackRow {...props} songMenu={songMenu} rowContext={props.rowContext ?? (target => {
      if (isAndroid) {
        target.focus({ preventScroll: true })
        setActionTrigger(target)
      } else menuTrigger.current?.querySelector<HTMLButtonElement>('button.collection-menu-trigger')?.click()
    })} />
    {actionTrigger && createPortal(<Modal title={track.title} className="centered-modal song-action-dialog" onClose={closeActions}>
      {onDeleteOffline ? <div className="song-action-items">
        <button type="button" className="danger" onClick={() => {
          closeActions(false)
          onDeleteOffline(actionTrigger)
        }}><Trash2 size={17} aria-hidden="true" />删除离线歌曲</button>
      </div> : <SongActionItems track={track} offline={offline} close={closeActions} trigger={actionTrigger} onEdit={editable ? () => setEditTrigger(actionTrigger) : undefined} />}
    </Modal>, document.body)}
    {editable && editTrigger && createPortal(<TrackEditor track={editable} close={closeEditor} />, document.body)}
  </>
}

export function TrackEditor({ track, close }: { track: Track; close: () => void }) {
  const { notify } = useCollections()
  const { replaceTrack } = usePlayback()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const form = new FormData(event.currentTarget)
    const title = String(form.get('title') ?? '').trim()
    if (!title) { setError('请输入歌曲名称'); return }
    const artist = String(form.get('artist') ?? '').trim()
    const album = String(form.get('album') ?? '').trim()
    const albumArtist = String(form.get('albumArtist') ?? '').trim()
    setBusy(true)
    setError('')
    try {
      const changes = {
        ...(title !== track.title && { title }),
        ...(artist !== (track.artist ?? '') && { artist }),
        ...(album !== (track.album ?? '') && { album }),
        ...(albumArtist !== (track.albumArtist ?? '') && { albumArtist }),
      }
      if (Object.keys(changes).length > 0) {
        const updated = await api.editTrack(track.id, changes)
        replaceTrack(updated)
        window.dispatchEvent(new CustomEvent('mymusic:track', { detail: updated }))
        notify('歌曲信息已保存')
      }
      close()
    } catch (cause) { setError(errorText(cause, '无法保存歌曲信息')) }
    finally { setBusy(false) }
  }

  return <Modal title="编辑歌曲" className="centered-modal" onClose={close}>
    <form className="edit-form" onSubmit={event => void save(event)}>
      <label>歌曲<input name="title" maxLength={400} required defaultValue={track.title} /></label>
      <label>歌手<input name="artist" maxLength={400} defaultValue={track.artist} /></label>
      <label>专辑<input name="album" maxLength={400} defaultValue={track.album} /></label>
      <label>专辑歌手<input name="albumArtist" maxLength={400} defaultValue={track.albumArtist} /></label>
      {error && <ErrorState message={error} />}
      <button type="submit" className="primary-button" disabled={busy}>{busy ? '保存中' : '保存'}</button>
    </form>
  </Modal>
}
