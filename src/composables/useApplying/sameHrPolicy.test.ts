import { describe, expect, it } from 'vitest'

import { getSameHrEligibleAt, normalizeSameHrStore, recordSameHr } from './sameHrPolicy'

const dayMs = 24 * 60 * 60 * 1000
const firstDelivery = new Date('2026-11-01T23:00:00').getTime()
const nextMonday = new Date('2026-11-02T00:00:00').getTime()

describe('same-HR rolling window', () => {
  it('blocks across calendar weeks until a full 14 days have elapsed', () => {
    const store = recordSameHr({}, 'account', 'hr-1', firstDelivery)
    const eligibleAt = firstDelivery + 14 * dayMs

    expect(getSameHrEligibleAt(store, 'account', 'hr-1', nextMonday)).toBe(eligibleAt)
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', eligibleAt - 1)).toBe(eligibleAt)
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', eligibleAt)).toBeUndefined()
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', eligibleAt + 1)).toBeUndefined()
    expect(getSameHrEligibleAt(store, 'account', 'hr-2', nextMonday)).toBeUndefined()
    expect(getSameHrEligibleAt(store, 'other-account', 'hr-1', nextMonday)).toBeUndefined()
  })

  it('uses the latest confirmed delivery and preserves all distinct timestamps', () => {
    const first = recordSameHr({}, 'account', 'hr-1', firstDelivery)
    const lastDelivery = firstDelivery + 15 * dayMs
    let store = recordSameHr(first, 'account', 'hr-1', lastDelivery)
    store = recordSameHr(store, 'account', 'hr-1', lastDelivery + 1_000)

    expect(store.account.map((record) => record.deliveredAt)).toEqual([
      firstDelivery,
      lastDelivery,
      lastDelivery + 1_000,
    ])
    expect(recordSameHr(store, 'account', 'hr-1', lastDelivery)).toBe(store)
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', lastDelivery + 14 * dayMs)).toBe(
      lastDelivery + 14 * dayMs + 1_000,
    )
  })

  it('keeps legacy IDs without inventing a delivery time', () => {
    const migrated = normalizeSameHrStore({
      account: ['hr-1', 'hr-1', { id: 'hr-2', date: '2026-02-30', origin: 'delivery' }],
    })
    expect(migrated.migrated).toBe(true)
    expect(migrated.store.account).toEqual([
      { id: 'hr-1', date: '', deliveredAt: 0, week: '', origin: 'legacy-unknown' },
      { id: 'hr-2', date: '', deliveredAt: 0, week: '', origin: 'legacy-unknown' },
    ])
    expect(getSameHrEligibleAt(migrated.store, 'account', 'hr-1', nextMonday)).toBeUndefined()
    expect(getSameHrEligibleAt(migrated.store, 'account', 'hr-2', nextMonday)).toBeUndefined()
  })

  it('uses the original date when migrating a 1.3.29 daily record', () => {
    const { store, migrated } = normalizeSameHrStore({
      account: { date: '2026-10-28', ids: ['hr-1'] },
    })
    const deliveredAt = new Date('2026-10-28T12:00:00').getTime()
    expect(migrated).toBe(true)
    expect(store.account[0]).toMatchObject({ id: 'hr-1', deliveredAt, origin: 'legacy-day' })
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', nextMonday)).toBe(deliveredAt + 14 * dayMs)
  })

  it('keeps batch-migrated unknown IDs out of the rolling window', () => {
    const { store, migrated } = normalizeSameHrStore({
      account: [
        { id: 'hr-1', date: '2026-11-01', deliveredAt: firstDelivery, week: '2026-10-26' },
        { id: 'hr-2', date: '2026-11-01', deliveredAt: firstDelivery, week: '2026-10-26' },
      ],
    })
    expect(migrated).toBe(true)
    expect(store.account).toEqual([
      { id: 'hr-1', date: '', deliveredAt: 0, week: '', origin: 'legacy-unknown' },
      { id: 'hr-2', date: '', deliveredAt: 0, week: '', origin: 'legacy-unknown' },
    ])
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', nextMonday)).toBeUndefined()
  })

  it('uses the timestamps from earlier versions regardless of the stored week', () => {
    const { store } = normalizeSameHrStore({
      account: {
        records: [
          { id: 'hr-1', date: '2026-11-01', deliveredAt: firstDelivery, week: '2026-10-19' },
          {
            id: 'hr-2',
            date: '2026-11-01',
            deliveredAt: firstDelivery + 1_000,
            week: '2026-10-26',
          },
        ],
      },
    })
    expect(store.account.every((record) => record.origin === 'delivery')).toBe(true)
    expect(getSameHrEligibleAt(store, 'account', 'hr-1', nextMonday)).toBe(
      firstDelivery + 14 * dayMs,
    )
  })
})
