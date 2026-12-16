export interface BatchRest {
  startedAt: number
  dueAt: number
  successCount: number
}

export const BATCH_REST_WAKE = 'agent-delivery:batch-rest-wake'

export function readBatchRest(checkpoint: unknown): BatchRest | undefined {
  const rest = (checkpoint as { batchRest?: BatchRest } | null)?.batchRest
  if (
    rest &&
    Number.isFinite(rest.startedAt) &&
    Number.isFinite(rest.dueAt) &&
    rest.dueAt > rest.startedAt &&
    Number.isInteger(rest.successCount) &&
    rest.successCount > 0
  )
    return rest
}
