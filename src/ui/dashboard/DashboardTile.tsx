import { useMemo, useState, type DragEvent, type FormEvent } from 'react'
import { useMessageStore, useMqttClient } from '../../app/hooks'
import type { MqttMessage } from '../../contracts'
import { extractValue, isStale, tileLabels, trafficLightColor, type SliderTile, type Tile } from './tiles'

const trafficLabels = { green: 'Grün', yellow: 'Gelb', red: 'Rot' }
const textDecoder = new TextDecoder('utf-8')

interface DashboardTileProps {
  tile: Tile
  message?: MqttMessage
  subscribed: boolean
  connected: boolean
  now: number
  onEdit: (opener: HTMLButtonElement) => void
  onDelete: () => void
  onMoveEarlier?: () => void
  onMoveLater?: () => void
  onDragStart: (event: DragEvent) => void
  onDragOver: (event: DragEvent) => void
  onDrop: (event: DragEvent) => void
}

function TileValue({ tile, value, binary }: { tile: Tile; value: string; binary: boolean }) {
  if (tile.type === 'switch') {
    const state = value === tile.onPayload ? 'Ein' : value === tile.offPayload ? 'Aus' : 'Unbekannt'
    return <p className="dashboard-reading">Empfangener Zustand: <strong>{state}</strong></p>
  }

  if (tile.type === 'trafficLight') {
    const number = Number(value)
    if (binary || !value.trim() || !Number.isFinite(number)) return <p>Der empfangene Wert ist keine Zahl.</p>
    const color = trafficLightColor(number, tile)
    return (
      <p className="dashboard-reading">
        <span className="dashboard-light" data-color={color} aria-hidden="true" />
        <strong>{trafficLabels[color]}</strong> <span>({value})</span>
      </p>
    )
  }

  return <p className="dashboard-reading">{tile.type === 'slider' && 'Empfangen: '}{value}{tile.unit && ` ${tile.unit}`}</p>
}

function SliderControl({ tile, disabled, publish }: {
  tile: SliderTile
  disabled: boolean
  publish: (payload: string) => Promise<void>
}) {
  const [value, setValue] = useState(String(tile.min))

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const payload = new FormData(event.currentTarget).get('target')
    if (typeof payload === 'string') void publish(payload)
  }

  return (
    <form className="dashboard-slider" onSubmit={submit}>
      <label>
        Sollwert: {value}{tile.unit && ` ${tile.unit}`}
        <input type="range" name="target" min={tile.min} max={tile.max} step={tile.step}
          value={value} onChange={(event) => setValue(event.target.value)} disabled={disabled} />
      </label>
      <button type="submit" disabled={disabled}>Senden</button>
    </form>
  )
}

/** Zeigt empfangene Nachrichten und sendet Befehle für bedienbare Kacheln. */
export function DashboardTile({
  tile, message, subscribed, connected, now, onEdit, onDelete,
  onMoveEarlier, onMoveLater, onDragStart, onDragOver, onDrop,
}: DashboardTileProps) {
  const mqtt = useMqttClient()
  const store = useMessageStore()
  const decoded = useMemo(() => message && store.decodePayload(message), [message, store])
  const [sending, setSending] = useState(false)
  const [error, setError] = useState('')
  let value = decoded && extractValue(decoded, tile.jsonPath)
  if (tile.type === 'switch' && message && decoded && !tile.jsonPath) {
    // Kommandopayloads sind exakte Zeichenfolgen. Der Store formatiert JSON für die Anzeige.
    value = decoded.format === 'binary' ? undefined : textDecoder.decode(message.payload)
  }

  async function publish(payload: string) {
    if ((tile.type !== 'switch' && tile.type !== 'slider') || !connected || sending) return
    setSending(true)
    setError('')
    try {
      await mqtt.publish({ topic: tile.commandTopic, payload, qos: tile.qos, retain: tile.retain })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Senden fehlgeschlagen.')
    } finally {
      setSending(false)
    }
  }

  return (
    <article className="dashboard-tile" onDragOver={onDragOver} onDrop={onDrop}>
      <header className="dashboard-tile-header">
        <div>
          <p className="dashboard-meta">{tileLabels[tile.type]}</p>
          <h3>{tile.title}</h3>
        </div>
        <span className="dashboard-drag" draggable onDragStart={onDragStart} title="Zum Verschieben ziehen" aria-hidden="true">⠿</span>
      </header>
      <code className="dashboard-topic">{tile.topic}</code>
      <div className="dashboard-tile-content">
        {!subscribed && <p>Topic nicht abonniert. <a href="#abonnements">Passendes Abo anlegen</a></p>}
        {subscribed && !message && <p>Warte auf die erste Nachricht.</p>}
        {message && value === undefined && <p>{tile.jsonPath ? 'JSON-Feld fehlt oder Payload ist kein JSON.' : 'Payload kann nicht als Zustand gelesen werden.'}</p>}
        {value !== undefined && <TileValue tile={tile} value={value} binary={decoded?.format === 'binary'} />}
        {message && (
          <p className="dashboard-meta">
            Empfangen: <time dateTime={new Date(message.receivedAt).toISOString()}>{new Date(message.receivedAt).toLocaleString('de-DE')}</time>
            {isStale(message.receivedAt, tile.staleAfterSeconds, now) && <strong className="dashboard-stale">Veraltet</strong>}
          </p>
        )}
        {tile.type === 'switch' && (
          <div className="dashboard-actions">
            <button type="button" disabled={!connected || sending} onClick={() => void publish(tile.onPayload)}>Ein senden</button>
            <button type="button" disabled={!connected || sending} onClick={() => void publish(tile.offPayload)}>Aus senden</button>
          </div>
        )}
        {tile.type === 'slider' && <SliderControl key={JSON.stringify([tile.commandTopic, tile.min, tile.max, tile.step])} tile={tile} disabled={!connected || sending} publish={publish} />}
        {(tile.type === 'switch' || tile.type === 'slider') && !connected && <p className="dashboard-meta">Zum Senden mit einem Broker verbinden.</p>}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer className="dashboard-actions">
        <button type="button" onClick={(event) => onEdit(event.currentTarget)} aria-label={`${tile.title} bearbeiten`}>Bearbeiten</button>
        <button type="button" onClick={onDelete} aria-label={`${tile.title} löschen`}>Löschen</button>
        <button type="button" onClick={onMoveEarlier} disabled={!onMoveEarlier} aria-label={`${tile.title} nach vorne verschieben`} title="Nach vorne verschieben">↑</button>
        <button type="button" onClick={onMoveLater} disabled={!onMoveLater} aria-label={`${tile.title} nach hinten verschieben`} title="Nach hinten verschieben">↓</button>
      </footer>
    </article>
  )
}
