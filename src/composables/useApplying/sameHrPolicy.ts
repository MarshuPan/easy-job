import { createStorageMutex } from '@/utils/storageMutex'

export const SAME_HR_WINDOW_DAYS = 14
const SAME_HR_WINDOW_MS = SAME_HR_WINDOW_DAYS * 24 * 60 * 60 * 1000

export type SameHrDeliveryRecord = {
  id: string
  /** 本地时间日期，便于人工复盘历史触达。 */
  date: string
  /** 成功建立沟通的本地时间戳。 */
  deliveredAt: number
  /** 保留旧版周一日期字段，兼容旧版本读取。 */
  week: string
  /**
   * 日期来源。只有真实投递或旧版带日期记录参与滚动去重。
   * legacy-unknown 只保留招聘者 ID，不会把迁移时刻伪造成投递时间。
   */
  origin: 'delivery' | 'legacy-day' | 'legacy-unknown'
}

export type SameHrStore = Record<string, SameHrDeliveryRecord[]>

export const sameHrStorageMutex = createStorageMutex('agent-delivery:same-hr')

function normalizeIds(value: unknown) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

function localDateKey(date: Date) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

function getNaturalWeekKey(timestamp: number) {
  const date = new Date(timestamp)
  const day = date.getDay()
  const daysSinceMonday = (day + 6) % 7
  date.setDate(date.getDate() - daysSinceMonday)
  return localDateKey(date)
}

function timestampForDate(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined
  const parsed = Date.parse(`${date}T12:00:00`)
  return Number.isFinite(parsed) && localDateKey(new Date(parsed)) === date ? parsed : undefined
}

function isDeliveryTimestamp(value: unknown): value is number {
  return typeof value === 'number' && value > 0 && Number.isFinite(new Date(value).getTime())
}

function createRecord(
  id: string,
  deliveredAt: number,
  date?: string,
  week?: string,
  origin: SameHrDeliveryRecord['origin'] = 'delivery',
) {
  if (origin === 'legacy-unknown') {
    return {
      id,
      date: '',
      deliveredAt: 0,
      week: '',
      origin,
    } satisfies SameHrDeliveryRecord
  }
  const normalizedDate =
    typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date)
      ? date
      : localDateKey(new Date(deliveredAt))
  return {
    id,
    date: normalizedDate,
    deliveredAt,
    week:
      typeof week === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(week)
        ? week
        : getNaturalWeekKey(deliveredAt),
    origin,
  } satisfies SameHrDeliveryRecord
}

function normalizeRecord(value: unknown): SameHrDeliveryRecord | null {
  if (typeof value !== 'object' || value == null || Array.isArray(value)) return null
  const source = value as Record<string, unknown>
  const id = typeof source.id === 'string' ? source.id.trim() : ''
  if (!id) return null
  const date = typeof source.date === 'string' ? source.date : ''
  const week = typeof source.week === 'string' ? source.week : undefined
  if (source.origin === 'legacy-unknown') {
    return createRecord(id, 0, undefined, undefined, 'legacy-unknown')
  }
  if (isDeliveryTimestamp(source.deliveredAt)) {
    const origin = source.origin === 'legacy-day' ? 'legacy-day' : 'delivery'
    return createRecord(id, source.deliveredAt, date, week, origin)
  }
  const deliveredAt = timestampForDate(date)
  return deliveredAt == null
    ? createRecord(id, 0, undefined, undefined, 'legacy-unknown')
    : createRecord(id, deliveredAt, date, week, 'legacy-day')
}

function recordsFromLegacyDay(value: Record<string, unknown>) {
  const date = typeof value.date === 'string' ? value.date : ''
  const deliveredAt = timestampForDate(date)
  return normalizeIds(value.ids).map((id) =>
    deliveredAt == null
      ? createRecord(id, 0, undefined, undefined, 'legacy-unknown')
      : createRecord(id, deliveredAt, date, undefined, 'legacy-day'),
  )
}

function hasExplicitOrigin(value: unknown) {
  if (typeof value !== 'object' || value == null || Array.isArray(value)) return false
  const origin = (value as Record<string, unknown>).origin
  return origin === 'delivery' || origin === 'legacy-day' || origin === 'legacy-unknown'
}

function normalizeParsedRecords(
  parsed: Array<{ record: SameHrDeliveryRecord; explicitOrigin: boolean }>,
) {
  // 1.3.30/1.3.31 converted an old string array by assigning one Date.now() value to
  // every ID. A real serial delivery cannot produce the same millisecond for multiple
  // recruiters, so quarantine those already-materialized batches as unknown history.
  const timestampCounts = new Map<number, number>()
  for (const item of parsed) {
    if (item.explicitOrigin || item.record.origin !== 'delivery' || item.record.deliveredAt <= 0) {
      continue
    }
    timestampCounts.set(
      item.record.deliveredAt,
      (timestampCounts.get(item.record.deliveredAt) ?? 0) + 1,
    )
  }
  const legacyBatchTimestamps = new Set(
    [...timestampCounts.entries()].filter(([, count]) => count > 1).map(([timestamp]) => timestamp),
  )

  return parsed.map(({ record, explicitOrigin }) => {
    if (!explicitOrigin && legacyBatchTimestamps.has(record.deliveredAt)) {
      return createRecord(record.id, 0, undefined, undefined, 'legacy-unknown')
    }
    return record
  })
}

/**
 * 读取并迁移所有历史形状：旧版数组、1.3.29 的 { date, ids }，以及当前的永久记录数组。
 * 以原始时间还原带日期的旧记录。只有 ID 的旧记录作为未知历史永久保留。
 */
export function normalizeSameHrStore(raw: unknown): { store: SameHrStore; migrated: boolean } {
  if (typeof raw !== 'object' || raw == null || Array.isArray(raw)) {
    return { store: {}, migrated: raw != null }
  }

  const store: SameHrStore = {}
  let migrated = false
  for (const [uid, value] of Object.entries(raw as Record<string, unknown>)) {
    let parsed: Array<{ record: SameHrDeliveryRecord; explicitOrigin: boolean }> = []
    if (Array.isArray(value)) {
      parsed = value.flatMap((item) => {
        if (typeof item === 'string') {
          return [
            {
              record: createRecord(item, 0, undefined, undefined, 'legacy-unknown'),
              explicitOrigin: true,
            },
          ]
        }
        const record = normalizeRecord(item)
        return record ? [{ record, explicitOrigin: hasExplicitOrigin(item) }] : []
      })
      // A string array is the oldest format; an array of records is already current.
      migrated ||= value.some((item) => {
        if (typeof item === 'string') return true
        const record = normalizeRecord(item)
        if (!record || typeof item !== 'object' || item == null || Array.isArray(item)) return true
        const source = item as Record<string, unknown>
        return (
          typeof source.date !== 'string' ||
          typeof source.deliveredAt !== 'number' ||
          typeof source.week !== 'string'
        )
      })
    } else if (typeof value === 'object' && value != null) {
      const source = value as Record<string, unknown>
      if (Array.isArray(source.records)) {
        parsed = source.records.flatMap((item) => {
          const record = normalizeRecord(item)
          return record ? [{ record, explicitOrigin: hasExplicitOrigin(item) }] : []
        })
        migrated ||= parsed.length !== source.records.length
        migrated ||= source.records.some((item) => {
          if (typeof item !== 'object' || item == null || Array.isArray(item)) return true
          const record = item as Record<string, unknown>
          return (
            typeof record.id !== 'string' ||
            typeof record.date !== 'string' ||
            typeof record.deliveredAt !== 'number' ||
            typeof record.week !== 'string'
          )
        })
      } else if ('date' in source || 'ids' in source) {
        parsed = recordsFromLegacyDay(source).map((record) => ({
          record,
          explicitOrigin: true,
        }))
        migrated = true
      } else {
        migrated = true
      }
    } else {
      migrated = true
    }

    const records = normalizeParsedRecords(parsed)
    migrated ||= records.some((item, index) => {
      const original = parsed[index]?.record
      return (
        !parsed[index]?.explicitOrigin ||
        original?.origin !== item.origin ||
        original?.week !== item.week ||
        original?.deliveredAt !== item.deliveredAt
      )
    })
    const unique = new Map<string, SameHrDeliveryRecord>()
    for (const record of records) {
      const key = `${record.id}\u0000${record.deliveredAt}`
      if (!unique.has(key)) unique.set(key, record)
    }
    if (unique.size > 0) {
      store[uid] = [...unique.values()].sort((a, b) => a.deliveredAt - b.deliveredAt)
    }
    if (records.length !== unique.size) migrated = true
  }
  return { store, migrated }
}

export function getSameHrEligibleAt(
  store: SameHrStore,
  uid: string,
  recruiterId: string | null | undefined,
  now = Date.now(),
) {
  if (!recruiterId) return undefined
  let latestDeliveryAt = 0
  for (const record of store[uid] ?? []) {
    if (record.id === recruiterId && record.origin !== 'legacy-unknown') {
      latestDeliveryAt = Math.max(latestDeliveryAt, record.deliveredAt)
    }
  }
  const eligibleAt = latestDeliveryAt + SAME_HR_WINDOW_MS
  return latestDeliveryAt > 0 && now < eligibleAt ? eligibleAt : undefined
}

export function recordSameHr(
  store: SameHrStore,
  uid: string,
  recruiterId: string,
  deliveredAt = Date.now(),
): SameHrStore {
  if (!recruiterId || !isDeliveryTimestamp(deliveredAt)) return store
  const current = store[uid] ?? []
  if (current.some((item) => item.id === recruiterId && item.deliveredAt === deliveredAt)) {
    return store
  }
  return {
    ...store,
    [uid]: [...current, createRecord(recruiterId, deliveredAt)].sort(
      (a, b) => a.deliveredAt - b.deliveredAt,
    ),
  }
}
