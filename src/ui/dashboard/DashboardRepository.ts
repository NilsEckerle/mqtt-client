/**
 * AP5 – Dashboard speichern, laden, exportieren und importieren.
 * Interne Schnittstelle von AP5.
 */
import { isTileTopic, type Tile } from './tiles'

export interface DashboardRepository {
  /** Kacheln in Anzeigereihenfolge. */
  load(): Tile[]
  save(tiles: readonly Tile[]): void
  exportJson(): string
  /** Ersetzt das Dashboard. Wirft bei ungültigen Daten, das alte bleibt dann erhalten. */
  importJson(json: string): Tile[]
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function hasPublishSettings(tile: Record<string, unknown>): boolean {
  return isTileTopic(tile.commandTopic) && (tile.qos === 0 || tile.qos === 1 || tile.qos === 2) &&
    typeof tile.retain === 'boolean'
}

function isTile(value: unknown): value is Tile {
  if (value === null || typeof value !== 'object') return false
  const tile = value as Record<string, unknown>
  if (typeof tile.id !== 'string' || !tile.id.trim() ||
      typeof tile.title !== 'string' || !tile.title.trim() || !isTileTopic(tile.topic) ||
      !isFiniteNumber(tile.staleAfterSeconds) || tile.staleAfterSeconds <= 0 ||
      (tile.jsonPath !== undefined && (typeof tile.jsonPath !== 'string' ||
        tile.jsonPath.split('.').some((key) => key.length === 0)))) return false

  switch (tile.type) {
    case 'value':
      return tile.unit === undefined || typeof tile.unit === 'string'
    case 'switch':
      return hasPublishSettings(tile) && typeof tile.onPayload === 'string' &&
        typeof tile.offPayload === 'string' && tile.onPayload !== tile.offPayload
    case 'trafficLight':
      return isFiniteNumber(tile.warnFrom) && isFiniteNumber(tile.alarmFrom) &&
        tile.alarmFrom >= tile.warnFrom
    case 'slider':
      return hasPublishSettings(tile) && isFiniteNumber(tile.min) && isFiniteNumber(tile.max) &&
        tile.max > tile.min && isFiniteNumber(tile.max - tile.min) &&
        isFiniteNumber(tile.step) && tile.step > 0 && tile.step <= tile.max - tile.min &&
        (tile.unit === undefined || typeof tile.unit === 'string')
    default:
      return false
  }
}

function validateTiles(value: unknown): Tile[] {
  if (!Array.isArray(value)) throw new Error('Das Dashboard muss eine JSON-Liste mit Kacheln sein.')
  const ids = new Set<string>()
  return value.map((tile: unknown, index) => {
    if (!isTile(tile)) throw new Error(`Ungültige Einstellungen in Kachel ${index + 1}.`)
    if (ids.has(tile.id)) throw new Error(`Doppelte Kachel-ID in Kachel ${index + 1}.`)
    ids.add(tile.id)
    return tile
  })
}

/** Speichert eine validierte Kachelliste in einem einzelnen Storage-Eintrag. */
export class LocalStorageDashboardRepository implements DashboardRepository {
  private readonly storage: Storage
  private readonly key: string

  /** `storage` ist austauschbar, damit sich die Klasse ohne Browser testen lässt. */
  constructor(storage: Storage, key = 'mqtt-client.dashboard') {
    this.storage = storage
    this.key = key
  }

  load(): Tile[] {
    const json = this.storage.getItem(this.key)
    return json === null ? [] : validateTiles(JSON.parse(json))
  }

  save(tiles: readonly Tile[]): void {
    this.storage.setItem(this.key, JSON.stringify(validateTiles(tiles)))
  }

  exportJson(): string {
    return JSON.stringify(this.load(), null, 2)
  }

  importJson(json: string): Tile[] {
    const tiles = validateTiles(JSON.parse(json))
    this.save(tiles)
    return tiles
  }
}
