/**
 * AP1 – Fake-Implementierung von `MqttClient` (Meilenstein 1!)
 *
 * Zweck: AP2, AP3 und AP4 können damit entwickeln und testen, BEVOR die echte
 * Broker-Anbindung fertig ist. Aktiv mit `npm run dev:fakes`.
 *
 * Soll-Verhalten:
 *  - connect() wechselt nach kurzer Verzögerung (z. B. 500 ms) über 'connecting' nach 'connected'.
 *    Eine brokerUrl, die "fail" enthält, führt zu 'error' (zum Testen der Fehleranzeige).
 *  - subscribe()/unsubscribe() pflegen die Abo-Liste und benachrichtigen die Listener.
 *  - Solange verbunden, wird z. B. jede Sekunde eine Zufallsnachricht erzeugt – aber NUR für
 *    Topics, die zu einem aktiven Abo passen. Beispiel-Topics:
 *      haus/kueche/temperatur   → "21.5"            (Zahl als Text)
 *      haus/wohnzimmer/licht    → "ON" / "OFF"      (Text)
 *      haus/garten/wetter       → {"temp":12.3,"wind":4}  (JSON)
 *      geraete/sensor42/raw     → zufällige Bytes   (binär)
 *  - publish() auf ein abonniertes Topic liefert die Nachricht als Echo über onMessage zurück.
 *
 * Das Topic-Matching ist eine vereinfachte Kopie von `topicMatches` aus AP2, weil sich die
 * Pakete nicht gegenseitig importieren dürfen (siehe ESLint-Regeln).
 */
import type {
  ConnectionOptions,
  ConnectionStatus,
  MqttClient,
  MqttMessage,
  PublishRequest,
  Subscription,
  Unsubscribe,
} from '../contracts'

const NO_SUBSCRIPTIONS: readonly Subscription[] = []

/** Simulierte Verbindungsdauer in Millisekunden. */
export const FAKE_CONNECT_DELAY_MS = 500

/** Abstand der Zufallsnachrichten in Millisekunden. */
export const FAKE_MESSAGE_INTERVAL_MS = 1000

/** Beispiel-Topics mit Payload-Erzeugung (siehe Dateikommentar). */
const SAMPLE_TRAFFIC: readonly { topic: string; payload: () => Uint8Array }[] = [
  { topic: 'haus/kueche/temperatur', payload: () => text((20 + Math.random() * 5).toFixed(1)) },
  { topic: 'haus/wohnzimmer/licht', payload: () => text(Math.random() < 0.5 ? 'ON' : 'OFF') },
  {
    topic: 'haus/garten/wetter',
    payload: () =>
      text(
        JSON.stringify({
          temp: Number((8 + Math.random() * 8).toFixed(1)),
          wind: Math.round(Math.random() * 10),
        }),
      ),
  },
  {
    topic: 'geraete/sensor42/raw',
    payload: () => crypto.getRandomValues(new Uint8Array(4)),
  },
]

function text(value: string): Uint8Array {
  return new TextEncoder().encode(value)
}

/**
 * Prüft, ob ein Topic zu einem Filter passt (Wildcards `+` und `#`).
 * Vereinfachte Kopie von `topicMatches` aus AP2: Die Pakete dürfen sich nicht gegenseitig importieren.
 */
function filterMatches(filter: string, topic: string): boolean {
  const f = filter.split('/')
  const t = topic.split('/')
  // $-Topics werden von Wildcards am Anfang nicht erfasst.
  if (topic.startsWith('$') && (f[0] === '+' || f[0] === '#')) return false
  for (let i = 0; i < f.length; i++) {
    if (f[i] === '#') return true
    if (i >= t.length) return false
    if (f[i] !== '+' && f[i] !== t[i]) return false
  }
  return f.length === t.length
}

export class FakeMqttClient implements MqttClient {
  private status: ConnectionStatus = 'disconnected'
  private lastError: string | null = null
  private connectTimer: ReturnType<typeof setTimeout> | null = null
  private pendingConnectReject: ((reason: Error) => void) | null = null
  private readonly statusListeners = new Set<(status: ConnectionStatus) => void>()
  /** Unveränderlicher Schnappschuss der Abos; wird bei jeder Änderung neu erzeugt. */
  private subscriptions: readonly Subscription[] = NO_SUBSCRIPTIONS
  private readonly subscriptionListeners = new Set<(subscriptions: readonly Subscription[]) => void>()
  private readonly messageListeners = new Set<(message: MqttMessage) => void>()
  private trafficTimer: ReturnType<typeof setInterval> | null = null
  private messageCounter = 0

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
    // Eine bestehende Verbindung (oder ein laufender Verbindungsversuch) wird vorher beendet.
    this.cancelPendingConnect()
    this.lastError = null
    this.setStatus('connecting')

    await new Promise<void>((resolve, reject) => {
      this.pendingConnectReject = reject
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null
        this.pendingConnectReject = null
        if (options.brokerUrl.includes('fail')) {
          this.lastError = 'Verbindung fehlgeschlagen (Fake: brokerUrl enthält "fail")'
          this.setStatus('error')
          reject(new Error(this.lastError))
          return
        }
        this.setStatus('connected')
        resolve()
      }, FAKE_CONNECT_DELAY_MS)
    })
  }

  async disconnect(): Promise<void> {
    this.cancelPendingConnect()
    this.setStatus('disconnected')
  }

  async publish(request: PublishRequest): Promise<void> {
    if (this.status !== 'connected') {
      throw new Error('Nicht verbunden: Nachricht kann nicht veröffentlicht werden')
    }
    // Echo nur, wenn es ein passendes Abo gibt – wie ein echter Broker.
    if (!this.matchesAnySubscription(request.topic)) return

    const payload = typeof request.payload === 'string' ? text(request.payload) : request.payload
    this.emitMessage(request.topic, payload, request.qos, request.retain)
  }

  async subscribe(subscription: Subscription): Promise<void> {
    const existing = this.subscriptions.find((s) => s.topicFilter === subscription.topicFilter)
    if (existing?.qos === subscription.qos) return

    // Gleicher Filter: nur die QoS wird aktualisiert, kein Duplikat.
    const others = this.subscriptions.filter((s) => s.topicFilter !== subscription.topicFilter)
    this.setSubscriptions([...others, { ...subscription }])
  }

  async unsubscribe(topicFilter: string): Promise<void> {
    if (!this.subscriptions.some((s) => s.topicFilter === topicFilter)) return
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

  /** Ersetzt den Schnappschuss und benachrichtigt die Listener. */
  private setSubscriptions(next: Subscription[]): void {
    this.subscriptions = next
    for (const listener of [...this.subscriptionListeners]) {
      listener(next)
    }
  }

  /** Setzt den Zustand und benachrichtigt die Listener nur bei einer tatsächlichen Änderung. */
  private setStatus(next: ConnectionStatus): void {
    if (this.status === next) return
    this.status = next
    if (next === 'connected') {
      this.startTraffic()
    } else {
      this.stopTraffic()
    }
    for (const listener of [...this.statusListeners]) {
      listener(next)
    }
  }

  private matchesAnySubscription(topic: string): boolean {
    return this.subscriptions.some((s) => filterMatches(s.topicFilter, topic))
  }

  /** Erzeugt solange verbunden etwa jede Sekunde eine Zufallsnachricht für ein passendes Abo. */
  private startTraffic(): void {
    this.stopTraffic()
    this.trafficTimer = setInterval(() => {
      const candidates = SAMPLE_TRAFFIC.filter((s) => this.matchesAnySubscription(s.topic))
      if (candidates.length === 0) return
      const pick = candidates[Math.floor(Math.random() * candidates.length)]
      this.emitMessage(pick.topic, pick.payload(), 0, false)
    }, FAKE_MESSAGE_INTERVAL_MS)
  }

  private stopTraffic(): void {
    if (this.trafficTimer !== null) {
      clearInterval(this.trafficTimer)
      this.trafficTimer = null
    }
  }

  /** Verteilt eine Nachricht an alle Listener. Ein fehlerhafter Listener blockiert die anderen nicht. */
  private emitMessage(topic: string, payload: Uint8Array, qos: 0 | 1 | 2, retain: boolean): void {
    this.messageCounter += 1
    const message: MqttMessage = {
      id: `fake-${this.messageCounter}`,
      topic,
      payload,
      qos,
      retain,
      receivedAt: Date.now(),
    }
    for (const listener of [...this.messageListeners]) {
      try {
        listener(message)
      } catch (error) {
        console.error('Nachricht-Listener fehlgeschlagen', error)
      }
    }
  }

  /** Bricht einen laufenden, simulierten Verbindungsaufbau ab; dessen Promise wird rejected. */
  private cancelPendingConnect(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer)
      this.connectTimer = null
    }
    if (this.pendingConnectReject !== null) {
      const reject = this.pendingConnectReject
      this.pendingConnectReject = null
      reject(new Error('Verbindungsaufbau abgebrochen'))
    }
  }
}
