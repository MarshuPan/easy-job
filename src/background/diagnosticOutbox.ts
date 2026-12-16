import { storage } from '#imports'

import type { LocalDiagnosticEvent } from './localDiagnosticSink'

export const queueKey = 'local:agent-delivery-local-log-queue'
export const healthKey = 'local:agent-delivery-local-log-health'
export const batchSize = 25

// [head, tail) is unacknowledged. A worker can exit between advancing head
// and removing the acknowledged keys, so record the cleanup position too.
interface Cursor {
  version: 2
  removed: number
  head: number
  tail: number
}

function validCursor(value: unknown): value is Cursor {
  const c = value as Cursor
  return (
    c?.version === 2 &&
    [c.removed, c.head, c.tail].every(Number.isSafeInteger) &&
    c.removed >= 0 &&
    c.removed <= c.head &&
    c.head <= c.tail
  )
}

function eventKey(index: number) {
  return `${queueKey}:event:${index}` as const
}

function entries(start: number, events: LocalDiagnosticEvent[]) {
  return events.map((value, i) => ({ key: eventKey(start + i), value }))
}

// All operations are serialized by the background sink. Only the uncommitted
// tail and the next send batch need to be resident in the worker.
export class DiagnosticOutbox {
  private readonly staged: LocalDiagnosticEvent[] = []
  private front: LocalDiagnosticEvent[] = []

  private constructor(private cursor: Cursor) {}

  static async open(rememberAccount: (uid: string) => void) {
    const saved = (await storage.getItem<unknown>(queueKey)) ?? []
    if (validCursor(saved)) return new DiagnosticOutbox(saved)
    if (!Array.isArray(saved)) throw new Error('Invalid log queue cursor')

    // Leave the legacy array intact until every numbered entry is durable.
    // Interrupted migrations can overwrite these same positions idempotently.
    for (let i = 0; i < saved.length; i += batchSize) {
      const batch: LocalDiagnosticEvent[] = saved.slice(i, i + batchSize)
      for (const event of batch) rememberAccount(event.accountUid)
      await storage.setItems(entries(i, batch))
    }
    const cursor: Cursor = { version: 2, removed: 0, head: 0, tail: saved.length }
    if (saved.length) await storage.setItem(queueKey, cursor)
    return new DiagnosticOutbox(cursor)
  }

  get length() {
    return this.cursor.tail - this.cursor.head + this.staged.length
  }

  get hasStaged() {
    return this.staged.length > 0
  }

  push(...events: LocalDiagnosticEvent[]) {
    this.staged.push(...events)
  }

  async peek() {
    const { head, tail } = this.cursor
    const size = Math.min(batchSize, tail - head)
    if (!size) return []
    if (this.front.length === size) return this.front
    const keys = Array.from({ length: size }, (_, i) => eventKey(head + i))
    const rows = await storage.getItems(keys)
    if (rows.length !== size || rows.some(({ value }) => !value || typeof value.id !== 'string'))
      throw new Error('Incomplete log queue batch')
    this.front = rows.map(({ value }) => value as LocalDiagnosticEvent)
    return this.front
  }

  async oldestAt() {
    return (await this.peek())[0]?.at ?? this.staged[0]?.at
  }

  async commit(health: object, acknowledged = 0) {
    const { head, tail } = this.cursor
    if (acknowledged > tail - head) throw new Error('Invalid log receipt size')
    const next = { ...this.cursor, head: head + acknowledged, tail: tail + this.staged.length }
    // WXT groups these local keys into one browser.storage.local.set call.
    await storage.setItems([
      ...entries(tail, this.staged),
      { key: queueKey, value: next },
      { key: healthKey, value: health },
    ])
    if (acknowledged) this.front = []
    if (head === tail) this.front = this.staged.slice(0, batchSize)
    this.cursor = next
    this.staged.length = 0
  }

  async clean() {
    while (this.cursor.removed < this.cursor.head) {
      const { removed, head } = this.cursor
      const count = Math.min(batchSize, head - removed)
      await storage.removeItems(Array.from({ length: count }, (_, i) => eventKey(removed + i)))
      this.cursor = { ...this.cursor, removed: removed + count }
    }
  }
}
