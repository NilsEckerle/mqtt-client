import { useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import { useConnectionStatus, useSubscriptions } from '../../app/hooks'
import { LocalStorageDashboardRepository } from './DashboardRepository'
import { DashboardTile } from './DashboardTile'
import { TileEditor } from './TileEditor'
import { matchesTileTopic, type Tile } from './tiles'
import { useLatestTileMessages } from './useLatestTileMessages'
import './dashboard.css'

const tileDragType = 'application/x-mqtt-dashboard-tile'

function openRepository() {
  let repository: LocalStorageDashboardRepository | null = null
  try {
    repository = new LocalStorageDashboardRepository(window.localStorage)
    return { repository, tiles: repository.load(), error: '' }
  } catch {
    const error = repository ? 'Das gespeicherte Dashboard konnte nicht geladen werden.'
      : 'Der Browser erlaubt keinen Zugriff auf den lokalen Speicher.'
    return { repository, tiles: [], error }
  }
}

/** Verwaltet die persönliche Kachelliste und verbindet sie mit MQTT- und Store-Daten. */
export function DashboardView() {
  const [initial] = useState(openRepository)
  const { repository } = initial
  const [tiles, setTiles] = useState<Tile[]>(initial.tiles)
  const [editor, setEditor] = useState<{ tile: Tile | null } | null>(null)
  const [error, setError] = useState(initial.error)
  const [notice, setNotice] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const importInput = useRef<HTMLInputElement>(null)
  const createButton = useRef<HTMLButtonElement>(null)
  const editorOpener = useRef<HTMLButtonElement | null>(null)
  const connected = useConnectionStatus() === 'connected'
  const subscriptions = useSubscriptions()
  const latestByTopic = useLatestTileMessages(tiles)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])

  useEffect(() => {
    if (editor || !editorOpener.current) return
    const opener = editorOpener.current
    editorOpener.current = null
    if (opener.isConnected) opener.focus()
    else createButton.current?.focus()
  }, [editor])

  function openEditor(tile: Tile | null, opener: HTMLButtonElement) {
    editorOpener.current = opener
    setEditor({ tile })
  }

  function save(next: Tile[]): boolean {
    setNotice('')
    try {
      if (!repository) throw new Error('Lokaler Speicher ist nicht verfügbar.')
      repository.save(next)
      setTiles(next)
      setError('')
      return true
    } catch (reason) {
      setError(reason instanceof Error ? `Speichern fehlgeschlagen: ${reason.message}` : 'Speichern fehlgeschlagen.')
      return false
    }
  }

  function saveTile(tile: Tile) {
    const next = editor?.tile ? tiles.map((item) => item.id === tile.id ? tile : item) : [...tiles, tile]
    if (save(next)) setEditor(null)
  }

  function moveTile(id: string, destination: number) {
    const source = tiles.findIndex((tile) => tile.id === id)
    if (source < 0 || source === destination || destination < 0 || destination >= tiles.length) return
    const next = [...tiles]
    const [tile] = next.splice(source, 1)
    next.splice(destination, 0, tile)
    save(next)
  }

  function startDrag(event: DragEvent, id: string) {
    event.dataTransfer.effectAllowed = 'move'
    event.dataTransfer.setData(tileDragType, id)
  }

  function allowDrop(event: DragEvent) {
    if (!event.dataTransfer.types.includes(tileDragType)) return
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
  }

  function dropTile(event: DragEvent, destination: number) {
    const id = event.dataTransfer.getData(tileDragType)
    if (!id) return
    event.preventDefault()
    moveTile(id, destination)
  }

  function exportDashboard() {
    if (!repository) return
    try {
      const file = new Blob([repository.exportJson()], { type: 'application/json' })
      const url = URL.createObjectURL(file)
      const download = document.createElement('a')
      download.href = url
      download.download = 'mqtt-dashboard.json'
      download.click()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      setError('')
    } catch {
      setError('Das Dashboard konnte nicht exportiert werden.')
    }
  }

  async function importDashboard(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !repository) return
    setNotice('')
    try {
      const json = await file.text()
      if (!window.confirm('Das aktuelle Dashboard durch die Kacheln aus dieser Datei ersetzen?')) return
      setTiles(repository.importJson(json))
      setEditor(null)
      setError('')
      setNotice('Dashboard importiert.')
    } catch (reason) {
      setError(reason instanceof Error ? `Import fehlgeschlagen: ${reason.message}` : 'Import fehlgeschlagen.')
    }
  }

  return (
    <section className="dashboard" aria-labelledby="mqtt-dashboard-heading">
      <header className="dashboard-heading">
        <h2 id="mqtt-dashboard-heading">Dashboard</h2>
        <div className="dashboard-actions">
          <button type="button" className="dashboard-primary" ref={createButton}
            onClick={(event) => openEditor(null, event.currentTarget)} disabled={!repository || editor?.tile === null}>
            Kachel anlegen
          </button>
          <button type="button" onClick={exportDashboard} disabled={!repository}>JSON exportieren</button>
          <button type="button" onClick={() => importInput.current?.click()} disabled={!repository}>JSON importieren</button>
          <input ref={importInput} type="file" accept=".json,application/json" hidden onChange={(event) => void importDashboard(event)} />
        </div>
      </header>
      <p className="dashboard-meta">Um Werte anzuzeigen, muss das jeweilige Empfangs-Topic unter <a href="#abonnements">Abonnements</a> abonniert sein.</p>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {editor && (
        <TileEditor key={editor.tile ? `edit-${editor.tile.id}` : 'new'} tile={editor.tile} onSave={saveTile} onCancel={() => setEditor(null)} />
      )}
      {!tiles.length && !editor && (
        <div className="dashboard-empty">
          <h3>Noch keine Kacheln</h3>
          <p>Lege eine Kachel für ein Gerät oder einen Messwert an.</p>
        </div>
      )}
      <div className="dashboard-grid">
        {tiles.map((tile, index) => {
          const subscribed = subscriptions.some(({ topicFilter }) => matchesTileTopic(topicFilter, tile.topic))
          const message = subscribed ? latestByTopic.get(tile.topic) : undefined
          return (
            <DashboardTile
              key={tile.id} tile={tile} message={message}
              subscribed={subscribed} connected={connected} now={now}
              onEdit={(opener) => openEditor(tile, opener)}
              onDelete={() => {
                if (save(tiles.filter((item) => item.id !== tile.id)) && editor?.tile?.id === tile.id) setEditor(null)
              }}
              onMoveEarlier={index > 0 ? () => moveTile(tile.id, index - 1) : undefined}
              onMoveLater={index < tiles.length - 1 ? () => moveTile(tile.id, index + 1) : undefined}
              onDragStart={(event) => startDrag(event, tile.id)}
              onDragOver={allowDrop}
              onDrop={(event) => dropTile(event, index)}
            />
          )
        })}
      </div>
    </section>
  )
}
