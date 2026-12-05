/**
 * AP1 – MQTT-Verbindungsschicht
 *
 * Echte Implementierung von `MqttClient` auf Basis der Bibliothek MQTT.js
 * (https://github.com/mqttjs/MQTT.js). Außerhalb von `src/mqtt/` darf niemand wissen,
 * dass es MQTT.js gibt.
 *
 * Entwurf:
 *  - MQTT.js wird über die schmale Schnittstelle `MqttJsConnection` angesprochen und per
 *    `ConnectFn` erzeugt. Dadurch lässt sich der Client ohne Broker testen (siehe Tests).
 *  - Ereignisse von MQTT.js werden auf `ConnectionStatus` abgebildet. Ereignisse einer
 *    bereits ersetzten oder beendeten Verbindung werden ignoriert.
 *  - Der erste Verbindungsversuch gilt als endgültig: Schlägt er fehl, wird der Client beendet
 *    (Zustand `error`). Auto-Reconnect greift erst, nachdem einmal verbunden war.
 *  - Das Wiederverbinden steuert diese Klasse selbst (MQTT.js kennt nur einen festen Abstand):
 *    Die Wartezeit verdoppelt sich von 1 s bis höchstens 30 s. Nach 10 erfolglosen Versuchen
 *    wird aufgegeben (Zustand `error`).
 *  - Abonnements bleiben in dieser Klasse erhalten und werden nach jedem (Re-)Connect
 *    wiederhergestellt, wenn der Broker keine Sitzung mehr kennt.
 */
import { connect as mqttConnect } from 'mqtt'
import type {
  ConnectionOptions,
  ConnectionStatus,
  MqttClient,
  MqttMessage,
  PublishRequest,
  QoS,
  Subscription,
  Unsubscribe,
} from '../contracts'

/** Wie lange `connect()` auf das CONNACK des Brokers wartet. */
export const CONNECT_TIMEOUT_MS = 10_000

/** Wartezeit vor dem ersten Wiederverbindungsversuch. Sie verdoppelt sich bei jedem Fehlschlag. */
export const RECONNECT_INITIAL_DELAY_MS = 1_000

/** Obergrenze der Wartezeit zwischen zwei Wiederverbindungsversuchen. */
export const RECONNECT_MAX_DELAY_MS = 30_000

/** Nach so vielen erfolglosen Versuchen wird aufgegeben (Zustand `error`). */
export const RECONNECT_MAX_ATTEMPTS = 10

/** Wartezeit vor Versuch Nr. `attempt` (1, 2, 3, …): 1 s, 2 s, 4 s, … höchstens 30 s. */
export function reconnectDelay(attempt: number): number {
  return Math.min(RECONNECT_MAX_DELAY_MS, RECONNECT_INITIAL_DELAY_MS * 2 ** (attempt - 1))
}

/** Wie lange `disconnect()` auf ein sauberes Beenden wartet, bevor es erzwungen wird. */
const GRACEFUL_END_TIMEOUT_MS = 2_000

const NO_SUBSCRIPTIONS: readonly Subscription[] = []

// ---------------------------------------------------------------------------
// Schmale Sicht auf MQTT.js
// ---------------------------------------------------------------------------

/** Ereignisse von MQTT.js, die wir auswerten. */
interface ConnectionEvents {
  connect: (connack: { sessionPresent?: boolean }) => void
  reconnect: () => void
  offline: () => void
  close: () => void
  end: () => void
  error: (error: unknown) => void
  message: (topic: string, payload: Uint8Array, packet: { qos?: QoS; retain?: boolean }) => void
}

type SubscribeCallback = (error: Error | null | undefined, granted?: { qos: number }[]) => void
type DoneCallback = (error?: Error | null) => void

/** Der Teil des MQTT.js-Clients, den wir benutzen. */
export interface MqttJsConnection {
  on<E extends keyof ConnectionEvents>(event: E, handler: ConnectionEvents[E]): unknown
  publish(
    topic: string,
    payload: string | Uint8Array,
    options: { qos: QoS; retain: boolean },
    callback: DoneCallback,
  ): unknown
  subscribe(topic: string, options: { qos: QoS }, callback: SubscribeCallback): unknown
  subscribe(topics: Record<string, { qos: QoS }>, callback: SubscribeCallback): unknown
  unsubscribe(topic: string, callback: DoneCallback): unknown
  end(force: boolean, callback?: () => void): unknown
  /** Startet einen neuen Verbindungsversuch (löst das Ereignis `reconnect` aus). */
  reconnect(): unknown
}

/** Verbindungsoptionen, wie MQTT.js sie erwartet (nur die, die wir setzen). */
export interface MqttJsConnectOptions {
  clientId: string
  username?: string
  password?: string
  keepalive: number
  clean: boolean
  /** Immer 0: Das Wiederverbinden übernimmt diese Klasse selbst (wachsende Wartezeiten). */
  reconnectPeriod: number
  connectTimeout: number
  /** Aus: Das Wiederherstellen der Abos übernimmt diese Klasse selbst. */
  resubscribe: boolean
  will?: { topic: string; payload: string; qos: QoS; retain: boolean }
}

export type ConnectFn = (url: string, options: MqttJsConnectOptions) => MqttJsConnection

const defaultConnect: ConnectFn = (url, options) =>
  mqttConnect(url, options) as unknown as MqttJsConnection

// ---------------------------------------------------------------------------
// Fehlermeldungen
// ---------------------------------------------------------------------------

/** Übersetzt Fehler von MQTT.js oder dem Browser in verständliche Meldungen. */
export function describeError(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : undefined
  const message =
    error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const text = `${String(code ?? '')} ${message}`

  // CONNACK-Rückgabecodes (MQTT 3.1.1: 1–5, MQTT 5: 134/135)
  if (code === 4 || code === 134 || /bad user ?name or password/i.test(message)) {
    return 'Benutzername oder Passwort falsch'
  }
  if (code === 5 || code === 135 || /not authori[sz]ed/i.test(message)) {
    return 'Nicht autorisiert: Der Broker verweigert den Zugriff'
  }
  if (code === 2 || /identifier rejected/i.test(message)) {
    return 'Client-ID vom Broker abgelehnt'
  }
  if (code === 1 || /unacceptable protocol/i.test(message)) {
    return 'Protokollversion vom Broker nicht unterstützt'
  }
  if (code === 3 || /server unavailable/i.test(message)) {
    return 'Broker nicht verfügbar'
  }
  if (/ETIMEDOUT|time(d)? ?out/i.test(text)) {
    return 'Zeitüberschreitung beim Verbinden'
  }
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|getaddrinfo|websocket|connect failed/i.test(text)) {
    return 'Broker nicht erreichbar'
  }
  if (message) return `Verbindungsfehler: ${message}`
  // Browser liefern bei WebSocket-Fehlern ein Event ohne Text.
  return 'Broker nicht erreichbar (WebSocket-Verbindung fehlgeschlagen)'
}

/** Ruft alle Listener auf. Ein fehlerhafter Listener blockiert die anderen nicht. */
function notify<T>(listeners: Set<(value: T) => void>, value: T): void {
  for (const listener of [...listeners]) {
    try {
      listener(value)
    } catch (error) {
      console.error('Listener fehlgeschlagen', error)
    }
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class MqttJsClient implements MqttClient {
  private readonly connectFn: ConnectFn
  private status: ConnectionStatus = 'disconnected'
  private lastError: string | null = null
  /** Unveränderlicher Schnappschuss; wird nur bei Änderungen neu erzeugt. */
  private subscriptions: readonly Subscription[] = NO_SUBSCRIPTIONS
  private connection: MqttJsConnection | null = null
  private abortPendingConnect: ((reason: Error) => void) | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** Erfolglose Wiederverbindungsversuche seit der letzten funktionierenden Verbindung. */
  private reconnectAttempts = 0
  private messageCounter = 0

  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>()
  private readonly messageListeners = new Set<(message: MqttMessage) => void>()
  private readonly subscriptionListeners = new Set<(subscriptions: readonly Subscription[]) => void>()

  /** `connectFn` ist nur für Tests austauschbar; im Normalbetrieb wird MQTT.js verwendet. */
  constructor(connectFn: ConnectFn = defaultConnect) {
    this.connectFn = connectFn
  }

  getStatus(): ConnectionStatus {
    return this.status
  }

  getLastError(): string | null {
    return this.lastError
  }

  getSubscriptions(): readonly Subscription[] {
    return this.subscriptions
  }

  async connect(options: ConnectionOptions): Promise<void> {
    // Eine bestehende Verbindung oder ein laufender Versuch wird vorher beendet.
    if (this.connection !== null || this.abortPendingConnect !== null) {
      await this.closeConnection()
    }
    this.lastError = null
    this.reconnectAttempts = 0

    const url = options.brokerUrl.trim()
    if (!/^wss?:\/\//i.test(url)) {
      const message = 'Ungültige Broker-URL: Sie muss mit ws:// oder wss:// beginnen'
      this.lastError = message
      this.setStatus('error')
      throw new Error(message)
    }

    this.setStatus('connecting')
    const connection = this.connectFn(url, {
      clientId: options.clientId,
      username: options.username,
      password: options.password,
      keepalive: options.keepAliveSeconds,
      clean: options.cleanSession,
      reconnectPeriod: 0, // Wiederverbinden übernimmt scheduleReconnect()
      connectTimeout: CONNECT_TIMEOUT_MS,
      resubscribe: false,
      will: options.lastWill
        ? {
            topic: options.lastWill.topic,
            payload: options.lastWill.payload,
            qos: options.lastWill.qos,
            retain: options.lastWill.retain,
          }
        : undefined,
    })
    this.connection = connection

    await new Promise<void>((resolve, reject) => {
      let settled = false
      let everConnected = false

      const timer = setTimeout(() => {
        failInitial(
          `Zeitüberschreitung: Der Broker hat nicht innerhalb von ${CONNECT_TIMEOUT_MS / 1000} Sekunden geantwortet`,
        )
      }, CONNECT_TIMEOUT_MS)

      /** Der erste Verbindungsversuch ist gescheitert: aufräumen, Zustand `error`, reject. */
      const failInitial = (message: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.abortPendingConnect = null
        this.dropConnection(connection)
        this.lastError = message
        this.setStatus('error')
        reject(new Error(message))
      }

      // Wird von closeConnection() aufgerufen (neues connect() oder disconnect()).
      this.abortPendingConnect = (reason) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.abortPendingConnect = null
        reject(reason)
      }

      connection.on('connect', (connack) => {
        if (this.connection !== connection) return
        if (!settled) {
          settled = true
          clearTimeout(timer)
          this.abortPendingConnect = null
          resolve()
        }
        everConnected = true
        this.clearReconnectTimer()
        this.reconnectAttempts = 0
        this.lastError = null
        this.setStatus('connected')
        if (!connack?.sessionPresent) this.restoreSubscriptions(connection)
      })

      connection.on('reconnect', () => {
        if (this.connection !== connection || !everConnected) return
        this.setStatus('reconnecting')
      })

      const onLost = (): void => {
        if (this.connection !== connection) return
        if (!settled) {
          failInitial('Broker nicht erreichbar')
          return
        }
        if (this.status !== 'connected' && this.status !== 'reconnecting') return
        if (options.autoReconnect) {
          this.scheduleReconnect(connection)
        } else {
          this.lastError ??= 'Verbindung zum Broker verloren'
          this.dropConnection(connection)
          this.setStatus('error')
        }
      }
      connection.on('offline', onLost)
      connection.on('close', onLost)

      connection.on('error', (error) => {
        if (this.connection !== connection) return
        const message = describeError(error)
        if (!settled) {
          failInitial(message)
          return
        }
        this.lastError = message
        if (!options.autoReconnect) {
          this.dropConnection(connection)
          this.setStatus('error')
        }
      })

      connection.on('end', () => {
        if (this.connection !== connection) return
        this.connection = null
        if (!settled) {
          failInitial('Verbindung wurde beendet')
        } else if (this.status !== 'error') {
          this.setStatus('disconnected')
        }
      })

      connection.on('message', (topic, payload, packet) => {
        if (this.connection !== connection) return
        this.messageCounter += 1
        const message: MqttMessage = {
          id: `mqtt-${Date.now().toString(36)}-${this.messageCounter}`,
          topic,
          // Kopie: MQTT.js darf seinen Puffer wiederverwenden.
          payload: new Uint8Array(payload),
          qos: packet?.qos ?? 0,
          retain: packet?.retain ?? false,
          receivedAt: Date.now(),
        }
        notify(this.messageListeners, message)
      })
    })
  }

  async disconnect(): Promise<void> {
    await this.closeConnection()
    this.setStatus('disconnected')
  }

  async publish(request: PublishRequest): Promise<void> {
    const connection = this.requireConnection('Nachricht kann nicht veröffentlicht werden')
    await new Promise<void>((resolve, reject) => {
      connection.publish(
        request.topic,
        request.payload,
        { qos: request.qos, retain: request.retain },
        (error) => {
          if (error) reject(new Error(`Veröffentlichen fehlgeschlagen: ${describeError(error)}`))
          else resolve()
        },
      )
    })
  }

  async subscribe(subscription: Subscription): Promise<void> {
    const connection = this.requireConnection('Abo kann nicht angelegt werden')
    const existing = this.subscriptions.find((s) => s.topicFilter === subscription.topicFilter)
    if (existing?.qos === subscription.qos) return

    await new Promise<void>((resolve, reject) => {
      connection.subscribe(subscription.topicFilter, { qos: subscription.qos }, (error, granted) => {
        if (error) {
          reject(new Error(`Abo fehlgeschlagen: ${describeError(error)}`))
        } else if (granted?.some((g) => g.qos === 128)) {
          // SUBACK mit Fehlercode 0x80: der Broker lehnt das Abo ab.
          reject(new Error(`Der Broker hat das Abo "${subscription.topicFilter}" abgelehnt`))
        } else {
          resolve()
        }
      })
    })

    // Gleicher Filter: nur die QoS wird aktualisiert, kein Duplikat.
    const others = this.subscriptions.filter((s) => s.topicFilter !== subscription.topicFilter)
    this.setSubscriptions([...others, { ...subscription }])
  }

  async unsubscribe(topicFilter: string): Promise<void> {
    if (!this.subscriptions.some((s) => s.topicFilter === topicFilter)) return

    // Ohne Verbindung genügt es, das Abo zu vergessen: Es wird dann nicht wiederhergestellt.
    const connection = this.status === 'connected' ? this.connection : null
    if (connection) {
      await new Promise<void>((resolve, reject) => {
        connection.unsubscribe(topicFilter, (error) => {
          if (error) reject(new Error(`Abo beenden fehlgeschlagen: ${describeError(error)}`))
          else resolve()
        })
      })
    }
    this.setSubscriptions(this.subscriptions.filter((s) => s.topicFilter !== topicFilter))
  }

  onStatusChange(listener: (status: ConnectionStatus) => void): Unsubscribe {
    this.statusListeners.add(listener)
    return () => {
      this.statusListeners.delete(listener)
    }
  }

  onMessage(listener: (message: MqttMessage) => void): Unsubscribe {
    this.messageListeners.add(listener)
    return () => {
      this.messageListeners.delete(listener)
    }
  }

  onSubscriptionsChange(listener: (subscriptions: readonly Subscription[]) => void): Unsubscribe {
    this.subscriptionListeners.add(listener)
    return () => {
      this.subscriptionListeners.delete(listener)
    }
  }

  // -------------------------------------------------------------------------
  // intern
  // -------------------------------------------------------------------------

  /** Setzt den Zustand und benachrichtigt die Listener nur bei einer tatsächlichen Änderung. */
  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return
    this.status = next
    notify(this.statusListeners, next)
  }

  private setSubscriptions(next: Subscription[]): void {
    this.subscriptions = next
    notify(this.subscriptionListeners, next)
  }

  private requireConnection(what: string): MqttJsConnection {
    if (this.status !== 'connected' || this.connection === null) {
      throw new Error(`Nicht verbunden: ${what}`)
    }
    return this.connection
  }

  /** Abonniert alle gemerkten Abos neu (nach (Re-)Connect ohne bestehende Sitzung). */
  private restoreSubscriptions(connection: MqttJsConnection): void {
    if (this.subscriptions.length === 0) return
    const topics: Record<string, { qos: QoS }> = {}
    for (const s of this.subscriptions) topics[s.topicFilter] = { qos: s.qos }

    connection.subscribe(topics, (error, granted) => {
      if (this.connection !== connection) return
      if (error || granted?.some((g) => g.qos === 128)) {
        this.lastError = 'Abos konnten nach dem Verbinden nicht vollständig wiederhergestellt werden'
      }
    })
  }

  /**
   * Plant den nächsten Wiederverbindungsversuch mit wachsender Wartezeit ein
   * (1 s, 2 s, 4 s, … höchstens 30 s). Nach zu vielen erfolglosen Versuchen wird aufgegeben.
   */
  private scheduleReconnect(connection: MqttJsConnection): void {
    if (this.reconnectTimer !== null) return // Der nächste Versuch ist schon eingeplant.

    if (this.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
      const reason = this.lastError ? `: ${this.lastError}` : ''
      this.lastError = `Wiederverbinden nach ${RECONNECT_MAX_ATTEMPTS} Versuchen aufgegeben${reason}`
      this.dropConnection(connection)
      this.setStatus('error')
      return
    }

    this.reconnectAttempts += 1
    this.setStatus('reconnecting')
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (this.connection !== connection) return
      try {
        connection.reconnect()
      } catch {
        // Der Versuch ist gescheitert; das folgende 'close' plant den nächsten ein.
      }
    }, reconnectDelay(this.reconnectAttempts))
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  /** Beendet die Verbindung hart und vergisst sie (nach einem Fehler). */
  private dropConnection(connection: MqttJsConnection): void {
    this.clearReconnectTimer()
    if (this.connection === connection) this.connection = null
    try {
      connection.end(true)
    } catch {
      // Die Verbindung ist ohnehin kaputt.
    }
  }

  /**
   * Beendet Verbindung und laufenden Verbindungsversuch. Sauber (mit DISCONNECT), damit der
   * Broker den Last Will nicht veröffentlicht; nach einer Frist wird erzwungen.
   */
  private async closeConnection(): Promise<void> {
    const connection = this.connection
    this.clearReconnectTimer()
    this.connection = null // Ereignisse der alten Verbindung werden ab jetzt ignoriert
    this.abortPendingConnect?.(new Error('Verbindungsaufbau abgebrochen'))
    if (connection === null) return

    await new Promise<void>((resolve) => {
      const forceTimer = setTimeout(() => {
        try {
          connection.end(true)
        } catch {
          // ignorieren
        }
        resolve()
      }, GRACEFUL_END_TIMEOUT_MS)
      try {
        connection.end(false, () => {
          clearTimeout(forceTimer)
          resolve()
        })
      } catch {
        clearTimeout(forceTimer)
        resolve()
      }
    })
  }
}
