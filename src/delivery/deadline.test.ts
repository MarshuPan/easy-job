import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { DeliveryResumeScheduler, waitForDeliveryDeadline } from './deadline'

describe('delivery deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('sleeps once for the whole interval and aborts without advancing time', async () => {
    const run = new AbortController()
    const spy = vi.spyOn(globalThis, 'setTimeout')
    try {
      const start = Date.now()
      const waiting = waitForDeliveryDeadline(start + 60_000, run.signal, () => false)
      expect(spy.mock.calls.at(-1)?.[1]).toBe(60_000)
      run.abort()
      await waiting
      expect(Date.now()).toBe(start)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps an early pageshow waiting and settles an overdue timer immediately on restore', async () => {
    const dueAt = Date.now() + 30_000
    const done = vi.fn()
    const waiting = waitForDeliveryDeadline(dueAt, undefined, () => false).then(done)
    window.dispatchEvent(new Event('pageshow'))
    await vi.advanceTimersByTimeAsync(29_999)
    expect(done).not.toHaveBeenCalled()
    vi.setSystemTime(dueAt + 40_000)
    window.dispatchEvent(new Event('pageshow'))
    await waiting
    expect(done).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('replaces and cancels recovery callbacks, including overdue pageshow events', async () => {
    const scheduler = new DeliveryResumeScheduler()
    const old = vi.fn(),
      current = vi.fn()
    scheduler.schedule(Date.now() + 10, old)
    scheduler.schedule(Date.now() + 20, current)
    await vi.advanceTimersByTimeAsync(12)
    window.dispatchEvent(new Event('pageshow'))
    expect(old).not.toHaveBeenCalled()
    expect(current).not.toHaveBeenCalled()
    vi.setSystemTime(Date.now() + 100)
    window.dispatchEvent(new Event('pageshow'))
    scheduler.schedule(Date.now() + 10, old)
    scheduler.cancel()
    await vi.advanceTimersByTimeAsync(200)
    window.dispatchEvent(new Event('pageshow'))
    expect(current).toHaveBeenCalledOnce()
    expect(old).not.toHaveBeenCalled()
  })
})
