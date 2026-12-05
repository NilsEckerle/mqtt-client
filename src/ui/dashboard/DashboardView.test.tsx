// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ServicesProvider } from '../../app/ServicesProvider'
import { createServices } from '../../app/services'
import { LocalStorageDashboardRepository } from './DashboardRepository'
import { DashboardView } from './DashboardView'
import type { Tile } from './tiles'

const receiveTopic = 'review/slow'
const otherTopic = 'review/fast'
const commandTopic = 'review/set'
const base = { id: 'test-tile', title: 'Testkachel', topic: receiveTopic, staleAfterSeconds: 2 }

const cases = [
  {
    tile: { ...base, type: 'value' },
    firstPayload: '42', firstReading: '42', nextPayload: '43', nextReading: '43',
  },
  {
    tile: { ...base, type: 'trafficLight', warnFrom: 30, alarmFrom: 50 },
    firstPayload: '42', firstReading: 'Gelb', nextPayload: '55', nextReading: 'Rot',
  },
  {
    tile: { ...base, type: 'switch', commandTopic, onPayload: 'ON', offPayload: 'OFF', qos: 0, retain: false },
    firstPayload: 'OFF', firstReading: 'Aus', nextPayload: 'ON', nextReading: 'Ein',
  },
] satisfies { tile: Tile; firstPayload: string; firstReading: string; nextPayload: string; nextReading: string }[]

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

it.each(cases)('behält den letzten Empfangswert der Kachel $tile.type bei Pufferverdrängung', async ({
  tile, firstPayload, firstReading, nextPayload, nextReading,
}) => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
  vi.stubEnv('VITE_USE_FAKES', 'true')
  const services = createServices()
  const { mqtt, messages } = services
  messages.setCapacity(1)
  new LocalStorageDashboardRepository(localStorage).save([tile])
  try {
    const connecting = mqtt.connect({
      brokerUrl: 'ws://localhost:9001', clientId: 'dashboard-test',
      keepAliveSeconds: 30, cleanSession: true, autoReconnect: false,
    })
    await vi.advanceTimersToNextTimerAsync()
    await connecting
    await mqtt.subscribe({ topicFilter: 'review/#', qos: 0 })
    render(<ServicesProvider services={services}><DashboardView /></ServicesProvider>)

    const card = screen.getByRole('article')
    const view = within(card)
    const receivedAt = () => card.querySelector('time')?.dateTime
    const publish = (topic: string, payload: string) => mqtt.publish({ topic, payload, qos: 0, retain: false })
    const firstAt = new Date().toISOString()
    await act(() => publish(receiveTopic, firstPayload))
    expect(view.getByText(firstReading)).toBeTruthy()
    expect(receivedAt()).toBe(firstAt)

    if (tile.type === 'switch') {
      await act(async () => { fireEvent.click(view.getByRole('button', { name: 'Ein senden' })) })
      expect(messages.getSnapshot().messages.map(({ topic }) => topic)).toEqual([commandTopic])
      expect(view.getByText(firstReading)).toBeTruthy()
    }

    await act(() => publish(otherTopic, 'noise'))
    expect(messages.getSnapshot().messages.map(({ topic }) => topic)).toEqual([otherTopic])
    expect(view.getByText(firstReading)).toBeTruthy()
    expect(receivedAt()).toBe(firstAt)
    expect(view.queryByText('Veraltet')).toBeNull()

    await act(() => vi.advanceTimersByTimeAsync(3000))
    expect(view.getByText('Veraltet')).toBeTruthy()
    expect(view.getByText(firstReading)).toBeTruthy()
    expect(receivedAt()).toBe(firstAt)

    const nextAt = new Date().toISOString()
    await act(async () => {
      await publish(receiveTopic, nextPayload)
      await publish(otherTopic, 'noise')
    })
    expect(messages.getSnapshot().messages.map(({ topic }) => topic)).toEqual([otherTopic])
    expect(view.getByText(nextReading)).toBeTruthy()
    expect(receivedAt()).toBe(nextAt)
    expect(view.queryByText('Veraltet')).toBeNull()

    await act(() => mqtt.unsubscribe('review/#'))
    expect(view.getByText(/Topic nicht abonniert/)).toBeTruthy()
    expect(view.queryByText(nextReading)).toBeNull()
    expect(receivedAt()).toBeUndefined()
  } finally {
    await act(() => mqtt.disconnect())
  }
})
