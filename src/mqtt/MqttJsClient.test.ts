/**
 * AP1 – Tests für `MqttJsClient`.
 *
 * MQTT.js wird durch eine Fake-Verbindung ersetzt (siehe `FakeConnection`), die Ereignisse wie
 * `connect`, `close` oder `error` auf Knopfdruck auslöst. So läuft der Zustandsautomat ohne Broker.
 * Ein Integrationstest gegen einen echten Mosquitto steht als Erweiterung im README.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionOptions, ConnectionStatus, QoS } from '../contracts'
import {
  CONNECT_TIMEOUT_MS,
  MqttJsClient,
  RECONNECT_INITIAL_DELAY_MS,
  RECONNECT_MAX_ATTEMPTS,
  RECONNECT_MAX_DELAY_MS,
  describeError,
  reconnectDelay,
  type ConnectFn,
  type MqttJsConnectOptions,
  type MqttJsConnection,
} from './MqttJsClient'

type Handler = (...args: unknown[]) => void

/** Stellt MQTT.js nach: Ereignisse werden mit `emit` ausgelöst, Aufrufe werden aufgezeichnet. */
class FakeConnection implements MqttJsConnection {
  readonly handlers = new Map<string, Handler[]>()
  readonly publishes: { topic: string; payload: string | Uint8Array; qos: QoS; retain: boolean }[] = []
  readonly subscribes: { topics: Record<string, { qos: QoS }> | string; qos?: QoS }[] = []
  readonly unsubscribes: string[] = []
  ended: { force: boolean }[] = []
  reconnects = 0

  /** Antwort auf subscribe(): Standard ist "gewährt". */
  subscribeError: Error | null = null
  grantedQos: number | null = null
  publishError: Error | null = null

  readonly url: string
  readonly options: MqttJsConnectOptions

  constructor(url: string, options: MqttJsConnectOptions) {
    this.url = url
    this.options = options
  }

  on(event: string, handler: (...args: never[]) => void): this {
    const list = this.handlers.get(event) ?? []
    list.push(handler as Handler)
    this.handlers.set(event, list)
    return this
  }

  emit(event: string, ...args: unknown[]): void {
    for (const handler of this.handlers.get(event) ?? []) handler(...args)
  }

  publish(
    topic: string,
    payload: string | Uint8Array,
    options: { qos: QoS; retain: boolean },
    callback: (error?: Error | null) => void,
  ): this {
    this.publishes.push({ topic, payload, ...options })
    callback(this.publishError)
    return this
  }

  subscribe(
    topics: string | Record<string, { qos: QoS }>,
    optionsOrCallback: { qos: QoS } | ((error: Error | null, granted?: { qos: number }[]) => void),
    maybeCallback?: (error: Error | null, granted?: { qos: number }[]) => void,
  ): this {
    const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
    const qos = typeof optionsOrCallback === 'function' ? undefined : optionsOrCallback.qos
    this.subscribes.push({ topics, qos })
    const granted =
      typeof topics === 'string'
        ? [{ qos: this.grantedQos ?? qos ?? 0 }]
        : Object.values(topics).map((t) => ({ qos: this.grantedQos ?? t.qos }))
    callback(this.subscribeError, this.subscribeError ? undefined : granted)
    return this
  }

  unsubscribe(topic: string, callback: (error?: Error | null) => void): this {
    this.unsubscribes.push(topic)
    callback(null)
    return this
  }

  end(force: boolean, callback?: () => void): this {
    this.ended.push({ force })
    callback?.()
    return this
  }

  /** Wie MQTT.js: ein neuer Versuch beginnt und meldet das Ereignis `reconnect`. */
  reconnect(): this {
    this.reconnects += 1
    this.emit('reconnect')
    return this
  }
}

const options = (overrides: Partial<ConnectionOptions> = {}): ConnectionOptions => ({
  brokerUrl: 'ws://localhost:9001',
  clientId: 'test-client',
  keepAliveSeconds: 30,
  cleanSession: true,
  autoReconnect: false,
  ...overrides,
})

/** Erzeugt einen Client samt Zugriff auf die erzeugten Fake-Verbindungen. */
function setup() {
  const connections: FakeConnection[] = []
  const connectFn: ConnectFn = (url, opts) => {
    const connection = new FakeConnection(url, opts)
    connections.push(connection)
    return connection
  }
  const client = new MqttJsClient(connectFn)
  const statuses: ConnectionStatus[] = []
  client.onStatusChange((status) => statuses.push(status))
  return { client, connections, statuses }
}

/** Verbindet den Client und liefert die Fake-Verbindung. */
async function connected(overrides: Partial<ConnectionOptions> = {}) {
  const ctx = setup()
  const connecting = ctx.client.connect(options(overrides))
  const connection = ctx.connections[0]
  connection.emit('connect', { sessionPresent: false })
  await connecting
  return { ...ctx, connection }
}

describe('MqttJsClient', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('connect()', () => {
    it('ist nach dem Erzeugen "disconnected" ohne Fehler und ohne Abos', () => {
      const { client } = setup()

      expect(client.getStatus()).toBe('disconnected')
      expect(client.getLastError()).toBeNull()
      expect(client.getSubscriptions()).toEqual([])
    })

    it('geht über connecting nach connected und meldet jeden Wechsel genau einmal', async () => {
      const { client, connections, statuses } = setup()

      const connecting = client.connect(options())
      expect(client.getStatus()).toBe('connecting')
      connections[0].emit('connect', { sessionPresent: false })
      await connecting

      expect(client.getStatus()).toBe('connected')
      expect(statuses).toEqual(['connecting', 'connected'])
    })

    it('resolved erst nach dem CONNACK', async () => {
      const { client, connections } = setup()
      let resolved = false

      const connecting = client.connect(options()).then(() => {
        resolved = true
      })
      await vi.advanceTimersByTimeAsync(1000)
      expect(resolved).toBe(false)

      connections[0].emit('connect', { sessionPresent: false })
      await connecting
      expect(resolved).toBe(true)
    })

    it('reicht alle ConnectionOptions an MQTT.js weiter', async () => {
      const { client, connections } = setup()
      const connecting = client.connect(
        options({
          brokerUrl: ' wss://broker.example:8081 ',
          clientId: 'abc',
          username: 'nils',
          password: 'geheim',
          keepAliveSeconds: 45,
          cleanSession: false,
          autoReconnect: true,
          lastWill: { topic: 'status/abc', payload: 'offline', qos: 1, retain: true },
        }),
      )
      connections[0].emit('connect', { sessionPresent: false })
      await connecting

      expect(connections[0].url).toBe('wss://broker.example:8081')
      expect(connections[0].options).toMatchObject({
        clientId: 'abc',
        username: 'nils',
        password: 'geheim',
        keepalive: 45,
        clean: false,
        reconnectPeriod: 0, // das Wiederverbinden steuert der Client selbst
        connectTimeout: CONNECT_TIMEOUT_MS,
        will: { topic: 'status/abc', payload: 'offline', qos: 1, retain: true },
      })
    })

    it('übergibt keinen Last Will, wenn keiner konfiguriert ist', async () => {
      const { connection } = await connected()

      expect(connection.options.will).toBeUndefined()
    })

    it('lehnt URLs ohne ws:// oder wss:// ab', async () => {
      const { client, connections } = setup()

      await expect(client.connect(options({ brokerUrl: 'mqtt://localhost:1883' }))).rejects.toThrow(
        'ws:// oder wss://',
      )

      expect(connections).toHaveLength(0)
      expect(client.getStatus()).toBe('error')
      expect(client.getLastError()).toContain('ws:// oder wss://')
    })

    it('beendet den Client und rejected, wenn der Broker nicht erreichbar ist', async () => {
      const { client, connections, statuses } = setup()

      const connecting = client.connect(options())
      const outcome = expect(connecting).rejects.toThrow('Broker nicht erreichbar')
      connections[0].emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
      await outcome

      expect(client.getStatus()).toBe('error')
      expect(client.getLastError()).toBe('Broker nicht erreichbar')
      expect(connections[0].ended).toEqual([{ force: true }])
      expect(statuses).toEqual(['connecting', 'error'])
    })

    it('meldet falsche Zugangsdaten verständlich', async () => {
      const { client, connections } = setup()

      const connecting = client.connect(options({ username: 'x', password: 'y' }))
      const outcome = expect(connecting).rejects.toThrow('Benutzername oder Passwort falsch')
      connections[0].emit(
        'error',
        Object.assign(new Error('Connection refused: Bad username or password'), { code: 4 }),
      )
      await outcome

      expect(client.getLastError()).toBe('Benutzername oder Passwort falsch')
    })

    it('rejected bei einem Timeout ohne CONNACK', async () => {
      const { client, connections } = setup()

      const connecting = client.connect(options())
      const outcome = expect(connecting).rejects.toThrow('Zeitüberschreitung')
      await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS)
      await outcome

      expect(client.getStatus()).toBe('error')
      expect(client.getLastError()).toContain('Zeitüberschreitung')
      expect(connections[0].ended).toEqual([{ force: true }])
    })

    it('ignoriert ein spätes CONNACK nach einem Fehlschlag', async () => {
      const { client, connections } = setup()
      const connecting = client.connect(options())
      const outcome = expect(connecting).rejects.toThrow()
      connections[0].emit('error', new Error('boom'))
      await outcome

      connections[0].emit('connect', { sessionPresent: false })

      expect(client.getStatus()).toBe('error')
    })

    it('schließt eine bestehende Verbindung sauber, bevor neu verbunden wird', async () => {
      const { client, connections, connection } = await connected()

      const reconnecting = client.connect(options({ clientId: 'zweiter' }))
      await vi.advanceTimersByTimeAsync(0) // die alte Verbindung wird zuerst beendet
      connections[1].emit('connect', { sessionPresent: false })
      await reconnecting

      expect(connection.ended).toEqual([{ force: false }])
      expect(connections).toHaveLength(2)
      expect(client.getStatus()).toBe('connected')
    })

    it('bricht einen laufenden Verbindungsversuch ab, wenn disconnect() aufgerufen wird', async () => {
      const { client } = setup()

      const connecting = client.connect(options())
      const outcome = expect(connecting).rejects.toThrow('abgebrochen')
      await client.disconnect()
      await outcome

      expect(client.getStatus()).toBe('disconnected')
    })
  })

  describe('Zustandsautomat', () => {
    it('wechselt bei Verbindungsverlust mit autoReconnect nach reconnecting und wieder nach connected', async () => {
      const { client, connection, statuses } = await connected({ autoReconnect: true })

      connection.emit('close')
      connection.emit('offline')
      connection.emit('reconnect')
      connection.emit('close')
      connection.emit('connect', { sessionPresent: true })

      expect(statuses).toEqual(['connecting', 'connected', 'reconnecting', 'connected'])
      expect(client.getStatus()).toBe('connected')
    })

    it('geht bei Verbindungsverlust ohne autoReconnect nach error', async () => {
      const { client, connection, statuses } = await connected({ autoReconnect: false })

      connection.emit('close')

      expect(client.getStatus()).toBe('error')
      expect(client.getLastError()).toBe('Verbindung zum Broker verloren')
      expect(statuses).toEqual(['connecting', 'connected', 'error'])
      expect(connection.ended).toEqual([{ force: true }])
    })

    it('behält bei Fehlern während des Wiederverbindens den Zustand und merkt sich die Meldung', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      connection.emit('close')

      connection.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))

      expect(client.getStatus()).toBe('reconnecting')
      expect(client.getLastError()).toBe('Broker nicht erreichbar')
    })

    it('löscht den Fehler nach erfolgreichem Verbinden', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      connection.emit('close')
      connection.emit('error', new Error('x'))
      expect(client.getLastError()).not.toBeNull()

      connection.emit('connect', { sessionPresent: true })

      expect(client.getLastError()).toBeNull()
    })

    it('ist nach disconnect() "disconnected" und beendet sauber (kein Last Will)', async () => {
      const { client, connection } = await connected()

      await client.disconnect()

      expect(client.getStatus()).toBe('disconnected')
      expect(connection.ended).toEqual([{ force: false }])
    })

    it('erzwingt das Beenden, wenn der Broker nicht antwortet', async () => {
      const { client, connection } = await connected()
      connection.end = (force: boolean) => {
        connection.ended.push({ force })
        return connection // Callback wird nie aufgerufen
      }

      const disconnecting = client.disconnect()
      await vi.advanceTimersByTimeAsync(2_000)
      await disconnecting

      expect(connection.ended).toEqual([{ force: false }, { force: true }])
      expect(client.getStatus()).toBe('disconnected')
    })

    it('resolved disconnect() auch ohne bestehende Verbindung', async () => {
      const { client } = setup()

      await expect(client.disconnect()).resolves.toBeUndefined()
      expect(client.getStatus()).toBe('disconnected')
    })

    it('ignoriert Ereignisse einer ersetzten Verbindung', async () => {
      const { client, connections, connection: first } = await connected()
      const replacing = client.connect(options())
      await vi.advanceTimersByTimeAsync(0) // die alte Verbindung wird zuerst beendet
      connections[1].emit('connect', { sessionPresent: false })
      await replacing

      first.emit('close')

      expect(client.getStatus()).toBe('connected')
    })

    it('ruft einen abgemeldeten Status-Listener nicht mehr auf', async () => {
      const { client, connections } = setup()
      const listener = vi.fn()
      client.onStatusChange(listener)()

      const connecting = client.connect(options())
      connections[0].emit('connect', { sessionPresent: false })
      await connecting

      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('Wiederverbinden (Exponential Backoff)', () => {
    /** Simuliert einen fehlgeschlagenen Versuch: Fehler und close nach reconnect(). */
    const failAttempt = (connection: FakeConnection) => {
      connection.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }))
      connection.emit('close')
    }

    it('berechnet die Wartezeit: 1 s, 2 s, 4 s, … höchstens 30 s', () => {
      expect([1, 2, 3, 4, 5, 6, 7, 20].map(reconnectDelay)).toEqual([
        1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
      ])
      expect(RECONNECT_INITIAL_DELAY_MS).toBe(1_000)
      expect(RECONNECT_MAX_DELAY_MS).toBe(30_000)
    })

    it('verbindet nicht sofort, sondern erst nach der Wartezeit', async () => {
      const { client, connection } = await connected({ autoReconnect: true })

      connection.emit('close')

      expect(client.getStatus()).toBe('reconnecting')
      expect(connection.reconnects).toBe(0)
      await vi.advanceTimersByTimeAsync(reconnectDelay(1) - 1)
      expect(connection.reconnects).toBe(0)
      await vi.advanceTimersByTimeAsync(1)
      expect(connection.reconnects).toBe(1)
    })

    it('verdoppelt die Wartezeit nach jedem fehlgeschlagenen Versuch', async () => {
      const { connection } = await connected({ autoReconnect: true })
      connection.emit('close')

      for (let attempt = 1; attempt <= 4; attempt++) {
        await vi.advanceTimersByTimeAsync(reconnectDelay(attempt) - 1)
        expect(connection.reconnects).toBe(attempt - 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(connection.reconnects).toBe(attempt)
        failAttempt(connection)
      }
    })

    it('plant pro Verlust nur einen Versuch ein, auch bei mehreren close/offline-Ereignissen', async () => {
      const { connection } = await connected({ autoReconnect: true })

      connection.emit('close')
      connection.emit('offline')
      connection.emit('close')
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)

      expect(connection.reconnects).toBe(1)
    })

    it('beginnt nach einer erfolgreichen Verbindung wieder bei der kurzen Wartezeit', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      connection.emit('close')
      await vi.advanceTimersByTimeAsync(reconnectDelay(1))
      failAttempt(connection)
      await vi.advanceTimersByTimeAsync(reconnectDelay(2))
      expect(connection.reconnects).toBe(2)

      connection.emit('connect', { sessionPresent: true })
      expect(client.getStatus()).toBe('connected')
      connection.emit('close')
      await vi.advanceTimersByTimeAsync(reconnectDelay(1))

      expect(connection.reconnects).toBe(3)
    })

    it('gibt nach zu vielen erfolglosen Versuchen auf und meldet das', async () => {
      const { client, connection, statuses } = await connected({ autoReconnect: true })
      connection.emit('close')

      for (let attempt = 1; attempt <= RECONNECT_MAX_ATTEMPTS; attempt++) {
        await vi.advanceTimersByTimeAsync(reconnectDelay(attempt))
        failAttempt(connection)
      }

      expect(connection.reconnects).toBe(RECONNECT_MAX_ATTEMPTS)
      expect(client.getStatus()).toBe('error')
      expect(client.getLastError()).toContain(`${RECONNECT_MAX_ATTEMPTS} Versuchen aufgegeben`)
      expect(client.getLastError()).toContain('Broker nicht erreichbar')
      expect(connection.ended).toEqual([{ force: true }])
      expect(statuses.at(-1)).toBe('error')

      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS * 2)
      expect(connection.reconnects).toBe(RECONNECT_MAX_ATTEMPTS)
    })

    it('verbindet nicht mehr, wenn währenddessen disconnect() aufgerufen wird', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      connection.emit('close')

      await client.disconnect()
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)

      expect(connection.reconnects).toBe(0)
      expect(client.getStatus()).toBe('disconnected')
    })

    it('verbindet nicht mehr, wenn währenddessen mit neuen Optionen verbunden wird', async () => {
      const { client, connections, connection: first } = await connected({ autoReconnect: true })
      first.emit('close')

      const replacing = client.connect(options())
      await vi.advanceTimersByTimeAsync(0)
      connections[1].emit('connect', { sessionPresent: false })
      await replacing
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)

      expect(first.reconnects).toBe(0)
      expect(client.getStatus()).toBe('connected')
    })

    it('versucht ohne autoReconnect gar nicht erst, sich wiederzuverbinden', async () => {
      const { client, connection } = await connected({ autoReconnect: false })

      connection.emit('close')
      await vi.advanceTimersByTimeAsync(RECONNECT_MAX_DELAY_MS)

      expect(connection.reconnects).toBe(0)
      expect(client.getStatus()).toBe('error')
    })
  })

  describe('Subscriptions', () => {
    it('legt ein Abo an, wenn der Broker es bestätigt, und benachrichtigt die Listener', async () => {
      const { client, connection } = await connected()
      const listener = vi.fn()
      client.onSubscriptionsChange(listener)

      await client.subscribe({ topicFilter: 'haus/#', qos: 1 })

      expect(connection.subscribes).toEqual([{ topics: 'haus/#', qos: 1 }])
      expect(client.getSubscriptions()).toEqual([{ topicFilter: 'haus/#', qos: 1 }])
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('rejected und übernimmt das Abo nicht, wenn der Broker es ablehnt (SUBACK 0x80)', async () => {
      const { client, connection } = await connected()
      connection.grantedQos = 128

      await expect(client.subscribe({ topicFilter: 'verboten/#', qos: 0 })).rejects.toThrow('abgelehnt')

      expect(client.getSubscriptions()).toEqual([])
    })

    it('rejected, wenn subscribe() einen Fehler meldet', async () => {
      const { client, connection } = await connected()
      connection.subscribeError = new Error('kaputt')

      await expect(client.subscribe({ topicFilter: 'a', qos: 0 })).rejects.toThrow('Abo fehlgeschlagen')

      expect(client.getSubscriptions()).toEqual([])
    })

    it('rejected ohne Verbindung', async () => {
      const { client } = setup()

      await expect(client.subscribe({ topicFilter: 'a', qos: 0 })).rejects.toThrow('Nicht verbunden')
    })

    it('aktualisiert bei gleichem Filter nur die QoS (kein Duplikat)', async () => {
      const { client, connection } = await connected()
      await client.subscribe({ topicFilter: 'haus/#', qos: 0 })

      await client.subscribe({ topicFilter: 'haus/#', qos: 2 })

      expect(client.getSubscriptions()).toEqual([{ topicFilter: 'haus/#', qos: 2 }])
      expect(connection.subscribes).toHaveLength(2)
    })

    it('sendet bei gleichem Filter und gleicher QoS nichts erneut', async () => {
      const { client, connection } = await connected()
      await client.subscribe({ topicFilter: 'haus/#', qos: 0 })

      await client.subscribe({ topicFilter: 'haus/#', qos: 0 })

      expect(connection.subscribes).toHaveLength(1)
    })

    it('entfernt ein Abo bei unsubscribe()', async () => {
      const { client, connection } = await connected()
      await client.subscribe({ topicFilter: 'a', qos: 0 })
      await client.subscribe({ topicFilter: 'b', qos: 0 })

      await client.unsubscribe('a')

      expect(connection.unsubscribes).toEqual(['a'])
      expect(client.getSubscriptions()).toEqual([{ topicFilter: 'b', qos: 0 }])
    })

    it('ignoriert unsubscribe() für unbekannte Filter', async () => {
      const { client, connection } = await connected()

      await client.unsubscribe('gibt/es/nicht')

      expect(connection.unsubscribes).toEqual([])
    })

    it('liefert dieselbe Array-Referenz, solange sich nichts ändert', async () => {
      const { client } = await connected()
      const before = client.getSubscriptions()
      expect(client.getSubscriptions()).toBe(before)

      await client.unsubscribe('gibt/es/nicht')
      expect(client.getSubscriptions()).toBe(before)

      await client.subscribe({ topicFilter: 'a', qos: 0 })
      expect(client.getSubscriptions()).not.toBe(before)
    })

    it('stellt die Abos nach einem Reconnect ohne Sitzung wieder her', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      await client.subscribe({ topicFilter: 'a/#', qos: 1 })
      await client.subscribe({ topicFilter: 'b/+', qos: 0 })
      connection.subscribes.length = 0

      connection.emit('close')
      connection.emit('connect', { sessionPresent: false })

      expect(connection.subscribes).toEqual([
        { topics: { 'a/#': { qos: 1 }, 'b/+': { qos: 0 } }, qos: undefined },
      ])
      expect(client.getSubscriptions()).toHaveLength(2)
    })

    it('abonniert nach einem Reconnect mit bestehender Sitzung nicht erneut', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      await client.subscribe({ topicFilter: 'a/#', qos: 1 })
      connection.subscribes.length = 0

      connection.emit('close')
      connection.emit('connect', { sessionPresent: true })

      expect(connection.subscribes).toEqual([])
    })
  })

  describe('publish()', () => {
    it('veröffentlicht mit QoS und Retain', async () => {
      const { client, connection } = await connected()

      await client.publish({ topic: 'haus/licht', payload: 'ON', qos: 1, retain: true })

      expect(connection.publishes).toEqual([
        { topic: 'haus/licht', payload: 'ON', qos: 1, retain: true },
      ])
    })

    it('akzeptiert binäre Payloads', async () => {
      const { client, connection } = await connected()
      const payload = new Uint8Array([1, 2, 3])

      await client.publish({ topic: 'raw', payload, qos: 0, retain: false })

      expect(connection.publishes[0].payload).toBe(payload)
    })

    it('rejected, wenn nicht verbunden', async () => {
      const { client } = setup()

      await expect(
        client.publish({ topic: 't', payload: 'x', qos: 0, retain: false }),
      ).rejects.toThrow('Nicht verbunden')
    })

    it('rejected, wenn MQTT.js einen Fehler meldet', async () => {
      const { client, connection } = await connected()
      connection.publishError = new Error('Puffer voll')

      await expect(
        client.publish({ topic: 't', payload: 'x', qos: 0, retain: false }),
      ).rejects.toThrow('Veröffentlichen fehlgeschlagen')
    })

    it('rejected nach einem Verbindungsverlust', async () => {
      const { client, connection } = await connected({ autoReconnect: true })
      connection.emit('close')

      await expect(
        client.publish({ topic: 't', payload: 'x', qos: 0, retain: false }),
      ).rejects.toThrow('Nicht verbunden')
    })
  })

  describe('Nachrichten', () => {
    it('wandelt eingehende Nachrichten in MqttMessage um', async () => {
      vi.setSystemTime(new Date('2026-12-05T12:00:00Z'))
      const { client, connection } = await connected()
      const received: unknown[] = []
      client.onMessage((m) => received.push(m))

      connection.emit('message', 'haus/temp', new Uint8Array([50, 49]), { qos: 1, retain: true })

      expect(received).toEqual([
        {
          id: expect.any(String),
          topic: 'haus/temp',
          payload: new Uint8Array([50, 49]),
          qos: 1,
          retain: true,
          receivedAt: new Date('2026-12-05T12:00:00Z').getTime(),
        },
      ])
    })

    it('kopiert die Payload, damit MQTT.js seinen Puffer wiederverwenden darf', async () => {
      const { client, connection } = await connected()
      const received: Uint8Array[] = []
      client.onMessage((m) => received.push(m.payload))
      const buffer = new Uint8Array([1, 2, 3])

      connection.emit('message', 't', buffer, { qos: 0, retain: false })
      buffer[0] = 99

      expect(received[0][0]).toBe(1)
    })

    it('vergibt jeder Nachricht eine eindeutige id', async () => {
      const { client, connection } = await connected()
      const ids: string[] = []
      client.onMessage((m) => ids.push(m.id))

      for (let i = 0; i < 3; i++) {
        connection.emit('message', 't', new Uint8Array(), { qos: 0, retain: false })
      }

      expect(new Set(ids).size).toBe(3)
    })

    it('blockiert andere Listener nicht, wenn einer einen Fehler wirft', async () => {
      const { client, connection } = await connected()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const second = vi.fn()
      client.onMessage(() => {
        throw new Error('kaputter Listener')
      })
      client.onMessage(second)

      connection.emit('message', 't', new Uint8Array(), { qos: 0, retain: false })

      expect(second).toHaveBeenCalledTimes(1)
    })

    it('ruft einen abgemeldeten Listener nicht mehr auf', async () => {
      const { client, connection } = await connected()
      const listener = vi.fn()
      client.onMessage(listener)()

      connection.emit('message', 't', new Uint8Array(), { qos: 0, retain: false })

      expect(listener).not.toHaveBeenCalled()
    })

    it('verwirft Nachrichten einer beendeten Verbindung', async () => {
      const { client, connection } = await connected()
      const listener = vi.fn()
      client.onMessage(listener)
      await client.disconnect()

      connection.emit('message', 't', new Uint8Array(), { qos: 0, retain: false })

      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('describeError()', () => {
    it.each([
      [Object.assign(new Error('x'), { code: 4 }), 'Benutzername oder Passwort falsch'],
      [Object.assign(new Error('x'), { code: 134 }), 'Benutzername oder Passwort falsch'],
      [Object.assign(new Error('x'), { code: 5 }), 'Nicht autorisiert: Der Broker verweigert den Zugriff'],
      [Object.assign(new Error('x'), { code: 2 }), 'Client-ID vom Broker abgelehnt'],
      [Object.assign(new Error('x'), { code: 1 }), 'Protokollversion vom Broker nicht unterstützt'],
      [Object.assign(new Error('x'), { code: 3 }), 'Broker nicht verfügbar'],
      [Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' }), 'Zeitüberschreitung beim Verbinden'],
      [Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }), 'Broker nicht erreichbar'],
      [new Error('getaddrinfo ENOTFOUND broker.invalid'), 'Broker nicht erreichbar'],
      [new Error('etwas Unerwartetes'), 'Verbindungsfehler: etwas Unerwartetes'],
      [{ type: 'error' }, 'Broker nicht erreichbar (WebSocket-Verbindung fehlgeschlagen)'],
    ])('übersetzt %j', (error, expected) => {
      expect(describeError(error)).toBe(expected)
    })
  })
})
