import { useCallback, useMemo, useSyncExternalStore } from 'react'
import { useMessageStore } from '../../app/hooks'
import type { MessageStore, MqttMessage } from '../../contracts'
import type { Tile } from './tiles'

function createLatestMessages(store: MessageStore) {
  let latest = new Map<string, MqttMessage>()

  return {
    getSnapshot: (): ReadonlyMap<string, MqttMessage> => latest,
    subscribe(tiles: readonly Tile[], onChange: () => void) {
      const topics = new Set(tiles.map(({ topic }) => topic))

      function update() {
        const next = new Map<string, MqttMessage>()
        for (const message of store.getSnapshot().messages) {
          if (next.size === topics.size) break
          if (topics.has(message.topic) && !next.has(message.topic)) {
            next.set(message.topic, message)
          }
        }
        for (const [topic, message] of latest) {
          if (topics.has(topic) && !next.has(topic)) next.set(topic, message)
        }

        if (next.size === latest.size && [...next].every(([topic, message]) => latest.get(topic) === message)) return
        latest = next
        onChange()
      }

      // Jede Store-Änderung erfassen, auch wenn React mehrere davon gemeinsam rendert.
      const unsubscribe = store.subscribe(update)
      update()
      return unsubscribe
    },
  }
}

/** Hält die letzte Nachricht pro Kachel-Topic unabhängig von der Pufferkapazität im Speicher. */
export function useLatestTileMessages(tiles: readonly Tile[]): ReadonlyMap<string, MqttMessage> {
  const store = useMessageStore()
  const source = useMemo(() => createLatestMessages(store), [store])
  const subscribe = useCallback((onChange: () => void) => source.subscribe(tiles, onChange), [source, tiles])
  return useSyncExternalStore(subscribe, source.getSnapshot)
}
