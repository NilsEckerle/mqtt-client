/**
 * AP1 – Tests gegen die Schnittstelle `MqttClient`.
 *
 * Die Tests laufen gegen den FakeMqttClient, weil sie keinen echten Broker brauchen.
 * Das gleiche Verhalten zeigt der MqttJsClient. Er wird in `MqttJsClient.test.ts` mit einer
 * simulierten MQTT.js-Verbindung und in `MqttJsClient.integration.test.ts` gegen einen echten
 * Mosquitto getestet.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConnectionOptions, ConnectionStatus } from '../contracts'
import { FAKE_CONNECT_DELAY_MS, FAKE_MESSAGE_INTERVAL_MS, FakeMqttClient } from './FakeMqttClient'

const options = (brokerUrl = 'ws://localhost:9001'): ConnectionOptions => ({
  brokerUrl,
  clientId: 'test-client',
  keepAliveSeconds: 30,
  cleanSession: true,
  autoReconnect: false,
})

describe('FakeMqttClient', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  describe('Verbindungszustand', () => {
    it('ist nach dem Erzeugen "disconnected"', () => {
      const client = new FakeMqttClient()

      expect(client.getStatus()).toBe('disconnected')
      expect(client.getLastError()).toBeNull()
    })

    it('durchläuft bei connect() die Zustände connecting → connected und benachrichtigt die Listener', async () => {
      const client = new FakeMqttClient()
      const seen: ConnectionStatus[] = []
      client.onStatusChange((status) => seen.push(status))

      const connecting = client.connect(options())
      expect(client.getStatus()).toBe('connecting')

      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      expect(client.getStatus()).toBe('connected')
      expect(seen).toEqual(['connecting', 'connected'])
    })

    it('geht bei einer brokerUrl mit "fail" in den Zustand "error" und connect() rejected', async () => {
      const client = new FakeMqttClient()

      const connecting = client.connect(options('ws://fail.example:9001'))
      const outcome = expect(connecting).rejects.toThrow('Verbindung fehlgeschlagen')
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await outcome

      expect(client.getStatus()).toBe('error')
      expect(client.getLastError()).toContain('Verbindung fehlgeschlagen')
    })

    it('ist nach disconnect() wieder "disconnected"', async () => {
      const client = new FakeMqttClient()
      const connecting = client.connect(options())
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      await client.disconnect()

      expect(client.getStatus()).toBe('disconnected')
    })

    it('ruft einen abgemeldeten Listener (Rückgabewert von onStatusChange) nicht mehr auf', async () => {
      const client = new FakeMqttClient()
      const listener = vi.fn()
      const unsubscribe = client.onStatusChange(listener)

      unsubscribe()
      await client.disconnect()
      const connecting = client.connect(options())
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('Abonnements', () => {
    it('nimmt ein neues Abo in getSubscriptions() auf und benachrichtigt onSubscriptionsChange', async () => {
      const client = new FakeMqttClient()
      const listener = vi.fn()
      client.onSubscriptionsChange(listener)

      await client.subscribe({ topicFilter: 'haus/#', qos: 1 })

      expect(client.getSubscriptions()).toEqual([{ topicFilter: 'haus/#', qos: 1 }])
      expect(listener).toHaveBeenCalledWith([{ topicFilter: 'haus/#', qos: 1 }])
    })

    it('aktualisiert bei erneutem subscribe() mit gleichem Filter nur die QoS (kein Duplikat)', async () => {
      const client = new FakeMqttClient()
      await client.subscribe({ topicFilter: 'haus/#', qos: 0 })
      const listener = vi.fn()
      client.onSubscriptionsChange(listener)

      await client.subscribe({ topicFilter: 'haus/#', qos: 2 })

      expect(client.getSubscriptions()).toEqual([{ topicFilter: 'haus/#', qos: 2 }])
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('entfernt ein Abo bei unsubscribe()', async () => {
      const client = new FakeMqttClient()
      await client.subscribe({ topicFilter: 'haus/#', qos: 0 })
      await client.subscribe({ topicFilter: 'geraete/+/raw', qos: 0 })
      const listener = vi.fn()
      client.onSubscriptionsChange(listener)

      await client.unsubscribe('haus/#')

      expect(client.getSubscriptions()).toEqual([{ topicFilter: 'geraete/+/raw', qos: 0 }])
      expect(listener).toHaveBeenCalledTimes(1)
    })

    it('liefert dieselbe Array-Referenz aus getSubscriptions(), solange sich nichts ändert', async () => {
      const client = new FakeMqttClient()
      const before = client.getSubscriptions()
      expect(client.getSubscriptions()).toBe(before)

      await client.unsubscribe('gibt/es/nicht') // ändert nichts
      expect(client.getSubscriptions()).toBe(before)

      await client.subscribe({ topicFilter: 'haus/#', qos: 0 })
      expect(client.getSubscriptions()).not.toBe(before)
    })
  })

  describe('Nachrichten', () => {
    it('liefert nur Nachrichten zu Topics, die zu einem aktiven Abo passen', async () => {
      const client = new FakeMqttClient()
      const received: string[] = []
      client.onMessage((m) => received.push(m.topic))
      await client.subscribe({ topicFilter: 'haus/kueche/#', qos: 0 })
      const connecting = client.connect(options())
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      await vi.advanceTimersByTimeAsync(FAKE_MESSAGE_INTERVAL_MS * 20)

      expect(received.length).toBeGreaterThan(0)
      expect(received.every((topic) => topic === 'haus/kueche/temperatur')).toBe(true)
    })

    it('vergibt jeder Nachricht eine eindeutige id', async () => {
      const client = new FakeMqttClient()
      const ids: string[] = []
      client.onMessage((m) => ids.push(m.id))
      await client.subscribe({ topicFilter: 'test/#', qos: 0 })
      const connecting = client.connect(options())
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      for (let i = 0; i < 3; i++) {
        await client.publish({ topic: 'test/x', payload: 'a', qos: 0, retain: false })
      }

      expect(ids).toHaveLength(3)
      expect(new Set(ids).size).toBe(3)
    })

    it('publish() auf ein abonniertes Topic kommt als Echo über onMessage zurück', async () => {
      const client = new FakeMqttClient()
      const listener = vi.fn()
      client.onMessage(listener)
      await client.subscribe({ topicFilter: 'test/topic', qos: 1 })
      const connecting = client.connect(options())
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      await client.publish({ topic: 'test/topic', payload: 'hallo', qos: 1, retain: true })

      expect(listener).toHaveBeenCalledTimes(1)
      const message = listener.mock.calls[0][0]
      expect(message.topic).toBe('test/topic')
      expect(new TextDecoder().decode(message.payload)).toBe('hallo')
      expect(message.qos).toBe(1)
      expect(message.retain).toBe(true)
    })

    it('publish() auf ein nicht abonniertes Topic erzeugt kein Echo', async () => {
      const client = new FakeMqttClient()
      const listener = vi.fn()
      client.onMessage(listener)
      const connecting = client.connect(options())
      await vi.advanceTimersByTimeAsync(FAKE_CONNECT_DELAY_MS)
      await connecting

      await client.publish({ topic: 'andere/topic', payload: 'hallo', qos: 0, retain: false })

      expect(listener).not.toHaveBeenCalled()
    })

    it('publish() im Zustand "disconnected" rejected', async () => {
      const client = new FakeMqttClient()

      await expect(
        client.publish({ topic: 'test/topic', payload: 'hallo', qos: 0, retain: false }),
      ).rejects.toThrow('Nicht verbunden')
    })
  })
})
