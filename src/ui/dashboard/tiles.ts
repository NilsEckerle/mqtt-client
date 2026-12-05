/**
 * AP5 – Datenmodell der Dashboard-Kacheln und reine Auswertungslogik.
 *
 * Interne Schnittstelle von AP5 (wird von keinem anderen Arbeitspaket genutzt).
 */
import type { DecodedPayload, QoS } from '../../contracts'

interface TileBase {
  id: string
  title: string
  /** Genaues Topic ohne Wildcards, dessen letzter Wert angezeigt wird. */
  topic: string
  /** Optional: Feld eines JSON-Payloads, Ebenen mit Punkt getrennt (z. B. `wetter.temp`). */
  jsonPath?: string
  /** Nach so vielen Sekunden ohne neue Nachricht gilt der Wert als veraltet. */
  staleAfterSeconds: number
}

export interface ValueTile extends TileBase {
  type: 'value'
  unit?: string
}

export interface SwitchTile extends TileBase {
  type: 'switch'
  /** Topic, auf das beim Schalten veröffentlicht wird. */
  commandTopic: string
  onPayload: string
  offPayload: string
  qos: QoS
  retain: boolean
}

export interface TrafficLightTile extends TileBase {
  type: 'trafficLight'
  /** Ab diesem Wert (einschließlich) gelb. */
  warnFrom: number
  /** Ab diesem Wert (einschließlich) rot. Muss >= warnFrom sein. */
  alarmFrom: number
}

export interface SliderTile extends TileBase {
  type: 'slider'
  commandTopic: string
  qos: QoS
  retain: boolean
  min: number
  max: number
  step: number
  unit?: string
}

export type Tile = ValueTile | SwitchTile | TrafficLightTile | SliderTile

export const tileLabels: Record<Tile['type'], string> = {
  value: 'Wert',
  switch: 'Schalter',
  trafficLight: 'Ampel',
  slider: 'Schieberegler',
}

export type TrafficLightColor = 'green' | 'yellow' | 'red'

/** Liefert den anzuzeigenden Wert (ggf. das JSON-Feld) oder `undefined`, wenn es ihn nicht gibt. */
export function extractValue(payload: DecodedPayload, jsonPath?: string): string | undefined {
  if (!jsonPath) return payload.display
  if (payload.format !== 'json') return undefined

  let value = payload.json
  for (const key of jsonPath.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
      return undefined
    }
    value = (value as Record<string, unknown>)[key]
  }

  return typeof value === 'string' ? value : JSON.stringify(value)
}

/** Bewertet die Grenzwerte einschließlich ihres jeweiligen Startwerts. */
export function trafficLightColor(value: number, tile: TrafficLightTile): TrafficLightColor {
  if (value >= tile.alarmFrom) return 'red'
  if (value >= tile.warnFrom) return 'yellow'
  return 'green'
}

/** `receivedAt` und `now` in Millisekunden seit 1970. */
export function isStale(receivedAt: number, staleAfterSeconds: number, now: number): boolean {
  return now - receivedAt > staleAfterSeconds * 1000
}

/** Prüft den konkreten Topicnamen für Empfang und Versand. */
export function isTileTopic(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 &&
    !/[+#]/.test(value) && !value.includes('\0') && new TextEncoder().encode(value).length <= 65535
}

/** Prüft, ob ein AP3-Abonnement das konkrete Kachel-Topic abdeckt. */
export function matchesTileTopic(filter: string, topic: string): boolean {
  const levels = filter.split('/')
  const topicLevels = topic.split('/')
  if (topic.startsWith('$') && (levels[0] === '+' || levels[0] === '#')) return false
  for (const [index, level] of levels.entries()) {
    if (level === '#' && index === levels.length - 1) return true
    if (index >= topicLevels.length || (level !== '+' && level !== topicLevels[index])) return false
  }
  return levels.length === topicLevels.length
}
