/** Platziert die Arbeitspakete in der gemeinsamen Oberfläche. */
import { useEffect, useRef, useSyncExternalStore } from 'react'
import { ConnectionPanel } from './ui/control/ConnectionPanel'
import { ConnectionStatusBadge } from './ui/control/ConnectionStatusBadge'
import { PublishPanel } from './ui/control/PublishPanel'
import { SubscriptionPanel } from './ui/control/SubscriptionPanel'
import { DashboardView } from './ui/dashboard/DashboardView'
import { MessagesView } from './ui/messages/MessagesView'

const views = [
  { id: 'dashboard', label: 'Dashboard', View: DashboardView },
  { id: 'verbindung', label: 'Verbindung', View: ConnectionPanel },
  { id: 'abonnements', label: 'Abonnements', View: SubscriptionPanel },
  { id: 'publish', label: 'Manuell senden', View: PublishPanel },
  { id: 'nachrichten', label: 'Nachrichten', View: MessagesView },
] as const

function currentView() {
  const hash = window.location.hash.slice(1)
  return views.find(({ id }) => id === hash)?.id ?? 'dashboard'
}

function subscribeToLocation(onChange: () => void) {
  window.addEventListener('hashchange', onChange)
  return () => window.removeEventListener('hashchange', onChange)
}

export function App() {
  const active = useSyncExternalStore(subscribeToLocation, currentView)
  const mainRef = useRef<HTMLElement>(null)

  useEffect(() => {
    if (window.location.hash) mainRef.current?.focus()
  }, [active])

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-width">
          <div className="app-masthead">
            <h1>MQTT Web Client</h1>
            <ConnectionStatusBadge />
          </div>
          <nav className="app-nav" aria-label="Hauptnavigation">
            {views.map(({ id, label }) => (
              <a key={id} href={`#${id}`} aria-current={active === id ? 'page' : undefined}>{label}</a>
            ))}
          </nav>
        </div>
      </header>
      <main className="app-main app-width" ref={mainRef} tabIndex={-1}>
        {views.map(({ id, View }) => (
          <div key={id} className={`app-view app-view--${id}`} hidden={active !== id}>
            <View />
          </div>
        ))}
      </main>
    </div>
  )
}
