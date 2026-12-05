import { describe, expect, it } from 'vitest'
import type { DecodedPayload } from '../../contracts'
import { LocalStorageDashboardRepository } from './DashboardRepository'
import { extractValue, isStale, matchesTileTopic, trafficLightColor, type Tile, type TrafficLightTile } from './tiles'

const jsonPayload: DecodedPayload = {
  format: 'json',
  display: '{ "wetter": { "temp": 0, "regen": false, "ort": "Berlin" } }',
  json: { wetter: { temp: 0, regen: false, ort: 'Berlin' } },
}
const trafficLight: TrafficLightTile = {
  id: 'ampel', title: 'Temperaturampel', topic: 'sensor/temp', type: 'trafficLight',
  staleAfterSeconds: 60, warnFrom: 25, alarmFrom: 30,
}
const tiles: Tile[] = [
  { id: 'wert', title: 'Temperatur', topic: 'sensor/temp', type: 'value', staleAfterSeconds: 60, unit: '°C' },
  trafficLight,
  {
    id: 'licht', title: 'Licht', topic: 'licht/status', type: 'switch', staleAfterSeconds: 10,
    commandTopic: 'licht/set', onPayload: 'ON', offPayload: 'OFF', qos: 1, retain: false,
  },
  {
    id: 'helligkeit', title: 'Helligkeit', topic: 'licht/level', type: 'slider', staleAfterSeconds: 30,
    jsonPath: 'level', commandTopic: 'licht/level/set', qos: 0, retain: true, min: 0, max: 100, step: 5, unit: '%',
  },
]

function memoryStorage(): Storage {
  const values = new Map<string, string>()
  return {
    get length() { return values.size },
    key: (index) => Array.from(values.keys())[index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value) },
    removeItem: (key) => { values.delete(key) },
    clear: () => { values.clear() },
  }
}

describe('extractValue', () => {
  it('liefert ohne jsonPath den dargestellten Text', () => {
    expect(extractValue(jsonPayload)).toBe(jsonPayload.display)
    expect(extractValue({ format: 'text', display: 'ON' })).toBe('ON')
  })

  it('liefert bei JSON das Feld zu einem verschachtelten jsonPath', () => {
    expect(extractValue(jsonPayload, 'wetter.temp')).toBe('0')
    expect(extractValue(jsonPayload, 'wetter.regen')).toBe('false')
    expect(extractValue(jsonPayload, 'wetter.ort')).toBe('Berlin')
  })

  it('liefert undefined, wenn das Feld fehlt oder der Payload kein JSON ist', () => {
    expect(extractValue(jsonPayload, 'wetter.wind')).toBeUndefined()
    expect(extractValue(jsonPayload, 'wetter.constructor.name')).toBeUndefined()
    expect(extractValue({ format: 'text', display: 'ON' }, 'temp')).toBeUndefined()
  })
})

describe('trafficLightColor', () => {
  it('ist unterhalb von warnFrom grün', () => {
    expect(trafficLightColor(24.99, trafficLight)).toBe('green')
  })

  it('ist ab warnFrom gelb und ab alarmFrom rot (Grenzen einschließlich)', () => {
    expect(trafficLightColor(25, trafficLight)).toBe('yellow')
    expect(trafficLightColor(29.99, trafficLight)).toBe('yellow')
    expect(trafficLightColor(30, trafficLight)).toBe('red')
    expect(trafficLightColor(25, { ...trafficLight, alarmFrom: 25 })).toBe('red')
  })
})

describe('isStale', () => {
  it('ist erst nach Ablauf von staleAfterSeconds wahr', () => {
    expect(isStale(1000, 5, 5999)).toBe(false)
    expect(isStale(1000, 5, 6000)).toBe(false)
    expect(isStale(1000, 5, 6001)).toBe(true)
  })
})

describe('matchesTileTopic', () => {
  it('berücksichtigt Wildcard-Abos und die Sonderregel für $-Topics', () => {
    expect(matchesTileTopic('sensor/temp', 'sensor/temp')).toBe(true)
    expect(matchesTileTopic('sensor/+/temp', 'sensor/kueche/temp')).toBe(true)
    expect(matchesTileTopic('sensor/+/temp', 'sensor/temp')).toBe(false)
    expect(matchesTileTopic('sensor/#', 'sensor')).toBe(true)
    expect(matchesTileTopic('#', '$SYS/status')).toBe(false)
    expect(matchesTileTopic('$SYS/#', '$SYS/status')).toBe(true)
  })
})

describe('LocalStorageDashboardRepository', () => {
  it('liefert bei leerem Storage eine leere Liste', () => {
    expect(new LocalStorageDashboardRepository(memoryStorage()).load()).toEqual([])
  })

  it('save() + load() erhält Kacheln und Reihenfolge', () => {
    const storage = memoryStorage()
    new LocalStorageDashboardRepository(storage).save(tiles)
    expect(new LocalStorageDashboardRepository(storage).load()).toEqual(tiles)
  })

  it('exportJson() + importJson() ergibt dasselbe Dashboard', () => {
    const source = new LocalStorageDashboardRepository(memoryStorage())
    const target = new LocalStorageDashboardRepository(memoryStorage())
    source.save(tiles)
    expect(target.importJson(source.exportJson())).toEqual(tiles)
    expect(target.load()).toEqual(tiles)
  })

  it('importJson() wirft bei ungültigen Daten und lässt das alte Dashboard unverändert', () => {
    const repository = new LocalStorageDashboardRepository(memoryStorage())
    repository.save(tiles)
    for (const invalid of [
      '{',
      '{}',
      JSON.stringify([...tiles, { ...tiles[0], topic: 'sensor/+' }]),
      JSON.stringify([...tiles, { ...tiles[1], alarmFrom: 20 }]),
      JSON.stringify([...tiles, { ...tiles[3], step: 0 }]),
      JSON.stringify([...tiles, tiles[0]]),
    ]) {
      expect(() => repository.importJson(invalid)).toThrow()
      expect(repository.load()).toEqual(tiles)
    }
  })
})
