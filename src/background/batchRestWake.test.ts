import { flushPromises } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BATCH_REST_WAKE } from '@/delivery/batchRest'

import { startBatchRestWake } from './batchRestWake'

const io = vi.hoisted(() => ({
  read: vi.fn(),
  watch: vi.fn(),
  listen: vi.fn(),
  create: vi.fn(),
  clear: vi.fn(),
  tabs: vi.fn(),
  send: vi.fn(),
  append: vi.fn(),
}))
vi.mock('#imports', () => ({
  storage: { getItem: io.read, watch: io.watch },
  browser: {
    alarms: { create: io.create, clear: io.clear, onAlarm: { addListener: io.listen } },
    tabs: { query: io.tabs, sendMessage: io.send },
  },
}))
vi.mock('./localDiagnosticSink', () => ({ appendLocalDiagnosticEvent: io.append }))

describe('batch rest alarm', () => {
  const dueAt = 700_000
  function tasks(status = 'running') {
    return {
      a: {
        status,
        accountUid: 'a',
        workerId: 'boss-tab-41:session',
        runId: 'run',
        checkpoint: { batchRest: { startedAt: 100_000, dueAt, successCount: 30 } },
      },
    }
  }
  async function alarm() {
    io.listen.mock.calls[0][0]({ name: BATCH_REST_WAKE })
    await flushPromises()
  }
  beforeEach(async () => {
    vi.useFakeTimers()
    vi.setSystemTime(150_000)
    vi.resetAllMocks()
    io.read.mockResolvedValue(tasks())
    io.tabs.mockResolvedValue([{ id: 41 }, { id: 42 }])
    io.send.mockResolvedValue({ type: BATCH_REST_WAKE, observed: true })
    startBatchRestWake()
    await flushPromises()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  it('rearms from storage on worker startup, ignoring early alarms and repeated checkpoints', async () => {
    expect(io.create).toHaveBeenCalledWith(
      BATCH_REST_WAKE,
      expect.objectContaining({ when: dueAt }),
    )
    io.watch.mock.calls[0][1](tasks())
    await alarm()
    expect(io.create).toHaveBeenCalledOnce()
    expect(io.tabs).not.toHaveBeenCalled()
    vi.setSystemTime(dueAt)
    await alarm()
    expect(io.send).toHaveBeenCalledOnce()
    expect(io.send).toHaveBeenCalledWith(41, { type: BATCH_REST_WAKE, runId: 'run' })
    expect(io.append.mock.calls[0][0].data.code).toBe('WAIT_OBSERVED')
  })
  it.each(['paused', 'stopped', 'failed', 'completed'])(
    'does not revive %s tasks',
    async (status) => {
      io.read.mockResolvedValue(tasks(status))
      vi.setSystemTime(dueAt)
      await alarm()
      expect(io.clear).toHaveBeenCalledWith(BATCH_REST_WAKE)
      expect(io.tabs).not.toHaveBeenCalled()
    },
  )
  it('distinguishes discarded, unresponsive and absent tabs without navigating', async () => {
    vi.setSystemTime(dueAt)
    io.tabs.mockResolvedValueOnce([{ id: 41, discarded: true }])
    await alarm()
    expect(io.send).not.toHaveBeenCalled()
    expect(io.append.mock.calls[0][0].data.states[0].code).toBe('DISCARDED')
    io.send.mockImplementation(() => new Promise(() => {}))
    await alarm()
    await vi.advanceTimersByTimeAsync(2_001)
    expect(io.append.mock.calls[1][0].data.states[0].code).toBe('NO_RESPONSE')
    io.tabs.mockResolvedValue([])
    await alarm()
    expect(io.append.mock.calls[2][0].data.code).toBe('NO_JOB_TAB')
  })
})
