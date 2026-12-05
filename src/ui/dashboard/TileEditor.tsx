import { useEffect, useRef, useState, type FormEvent } from 'react'
import { isTileTopic, tileLabels, type Tile } from './tiles'

interface TileEditorProps {
  tile: Tile | null
  onSave: (tile: Tile) => void
  onCancel: () => void
}

/** Formular für gemeinsame und typspezifische Kacheleinstellungen. */
export function TileEditor({ tile, onSave, onCancel }: TileEditorProps) {
  const titleInput = useRef<HTMLInputElement>(null)
  const [type, setType] = useState<Tile['type']>(tile?.type ?? 'value')
  const [error, setError] = useState('')
  const publishTile = tile?.type === 'switch' || tile?.type === 'slider' ? tile : undefined
  const switchTile = tile?.type === 'switch' ? tile : undefined
  const trafficLight = tile?.type === 'trafficLight' ? tile : undefined
  const slider = tile?.type === 'slider' ? tile : undefined
  const unit = tile?.type === 'value' || tile?.type === 'slider' ? tile.unit : undefined

  useEffect(() => { titleInput.current?.focus() }, [])

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const field = (name: string) => String(fields.get(name) ?? '')
    const title = field('title').trim()
    const topic = field('topic')
    const jsonPath = field('jsonPath').trim()
    const staleAfterSeconds = Number(field('staleAfterSeconds'))
    if (!title || !isTileTopic(topic)) {
      setError('Gib einen Titel und ein gültiges Empfangs-Topic ohne + oder # ein.')
      return
    }
    if (jsonPath && jsonPath.split('.').some((key) => key.length === 0)) {
      setError('Gib einen Feldnamen pro Ebene ein, zum Beispiel wetter.temp.')
      return
    }

    const base = { id: tile?.id ?? crypto.randomUUID(), title, topic, jsonPath: jsonPath || undefined, staleAfterSeconds }
    const displayUnit = field('unit').trim() || undefined
    if (type === 'value') {
      onSave({ ...base, type, unit: displayUnit })
      return
    }
    if (type === 'trafficLight') {
      const warnFrom = Number(field('warnFrom'))
      const alarmFrom = Number(field('alarmFrom'))
      if (alarmFrom < warnFrom) {
        setError('Die Alarmschwelle muss mindestens so hoch wie die Warnschwelle sein.')
        return
      }
      onSave({ ...base, type, warnFrom, alarmFrom })
      return
    }

    const commandTopic = field('commandTopic') || topic
    if (!isTileTopic(commandTopic)) {
      setError('Gib ein gültiges Sende-Topic ohne + oder # ein.')
      return
    }
    const qos = field('qos') === '2' ? 2 : field('qos') === '1' ? 1 : 0
    const retain = fields.has('retain')
    const command = { commandTopic, qos, retain } as const
    if (type === 'switch') {
      const onPayload = field('onPayload')
      const offPayload = field('offPayload')
      if (onPayload === offPayload) {
        setError('Die Payloads für Ein und Aus müssen sich unterscheiden.')
        return
      }
      onSave({ ...base, ...command, type, onPayload, offPayload })
      return
    }

    const min = Number(field('min'))
    const max = Number(field('max'))
    const step = Number(field('step'))
    if (max <= min || !Number.isFinite(max - min) || step <= 0 || step > max - min) {
      setError('Das Maximum muss über dem Minimum liegen. Die Schrittweite muss positiv sein und in den Bereich passen.')
      return
    }
    onSave({ ...base, ...command, type, min, max, step, unit: displayUnit })
  }

  return (
    <form className="dashboard-editor" onSubmit={submit} onChange={() => setError('')}>
      <h3>{tile ? 'Kachel bearbeiten' : 'Kachel anlegen'}</h3>
      <div className="dashboard-fields">
        <label>Titel<input ref={titleInput} name="title" defaultValue={tile?.title} required /></label>
        <label>Empfangs-Topic<input name="topic" defaultValue={tile?.topic} required /></label>
        <label>
          Kacheltyp
          <select value={type} onChange={(event) => setType(event.target.value as Tile['type'])}>
            {Object.entries(tileLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
        <label>JSON-Feld (optional)<input name="jsonPath" defaultValue={tile?.jsonPath} placeholder="wetter.temp" /></label>
        <label>
          Veraltet nach (Sekunden)
          <input type="number" name="staleAfterSeconds" min="0.001" step="any" defaultValue={tile?.staleAfterSeconds ?? 60} required />
        </label>
        {(type === 'value' || type === 'slider') && (
          <label>Einheit (optional)<input name="unit" defaultValue={unit} placeholder="°C" /></label>
        )}
        {type === 'trafficLight' && (
          <>
            <label>Warnschwelle (gelb)<input type="number" name="warnFrom" step="any" defaultValue={trafficLight?.warnFrom ?? 25} required /></label>
            <label>Alarmschwelle (rot)<input type="number" name="alarmFrom" step="any" defaultValue={trafficLight?.alarmFrom ?? 30} required /></label>
          </>
        )}
        {(type === 'switch' || type === 'slider') && (
          <>
            <label>
              Sende-Topic (optional)
              <input name="commandTopic" defaultValue={publishTile?.commandTopic === tile?.topic ? '' : publishTile?.commandTopic} placeholder="Wie Empfangs-Topic" />
            </label>
            <label>QoS<select name="qos" defaultValue={publishTile?.qos ?? 0}><option>0</option><option>1</option><option>2</option></select></label>
            <label className="dashboard-checkbox"><input type="checkbox" name="retain" defaultChecked={publishTile?.retain} /> Retain</label>
          </>
        )}
        {type === 'switch' && (
          <>
            <label>Ein-Payload<input name="onPayload" defaultValue={switchTile?.onPayload ?? 'ON'} /></label>
            <label>Aus-Payload<input name="offPayload" defaultValue={switchTile?.offPayload ?? 'OFF'} /></label>
          </>
        )}
        {type === 'slider' && (
          <>
            <label>Minimum<input type="number" name="min" step="any" defaultValue={slider?.min ?? 0} required /></label>
            <label>Maximum<input type="number" name="max" step="any" defaultValue={slider?.max ?? 100} required /></label>
            <label>Schrittweite<input type="number" name="step" step="any" defaultValue={slider?.step ?? 1} required /></label>
          </>
        )}
      </div>
      {error && <p role="alert">{error}</p>}
      <div className="dashboard-actions">
        <button type="submit" className="dashboard-primary">Speichern</button>
        <button type="button" onClick={onCancel}>Abbrechen</button>
      </div>
    </form>
  )
}
