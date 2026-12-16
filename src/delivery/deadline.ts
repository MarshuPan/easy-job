import { delay } from '@/utils'

import { BATCH_REST_WAKE } from './batchRest'

// A restored page may receive a visibility event before its delayed timer.
// Both paths must respect the same deadline.
function onPageWake(wake: () => void, restTaskId?: string) {
  const alarm = (event: Event) => {
    if ((event as CustomEvent).detail !== restTaskId) return
    event.preventDefault()
    wake()
  }
  const visible = () => {
    if (document.visibilityState === 'visible') wake()
  }
  document.addEventListener('visibilitychange', visible)
  document.addEventListener('resume', wake)
  if (restTaskId) window.addEventListener(BATCH_REST_WAKE, alarm)
  window.addEventListener('pageshow', wake)
  return () => {
    document.removeEventListener('visibilitychange', visible)
    document.removeEventListener('resume', wake)
    if (restTaskId) window.removeEventListener(BATCH_REST_WAKE, alarm)
    window.removeEventListener('pageshow', wake)
  }
}

export async function waitForDeliveryDeadline(
  dueAt: number,
  signal: AbortSignal | undefined,
  stopped: () => boolean,
  restTaskId?: string,
) {
  if (signal?.aborted || stopped() || Date.now() >= dueAt) return
  const timer = new AbortController()
  const cancel = () => timer.abort()
  signal?.addEventListener('abort', cancel, { once: true })
  const detach = onPageWake(() => {
    if (Date.now() >= dueAt) cancel()
  }, restTaskId)
  try {
    // A timer may finish just before a fractional deadline. Only the
    // remaining duration is scheduled, never the full interval again.
    while (!timer.signal.aborted && !stopped()) {
      const left = dueAt - Date.now()
      if (left <= 0) break
      await delay(Math.ceil(left) / 1000, timer.signal)
    }
  } finally {
    detach()
    signal?.removeEventListener('abort', cancel)
  }
}

/** At most one recovery request is armed for the current page. */
export class DeliveryResumeScheduler {
  private cancelPending?: () => void

  cancel() {
    this.cancelPending?.()
    this.cancelPending = undefined
  }

  schedule(dueAt: number, wake: () => void) {
    this.cancel()
    const fire = () => {
      if (this.cancelPending !== cancel) return
      this.cancel()
      wake()
    }
    const detach = onPageWake(() => {
      if (Date.now() >= dueAt) fire()
    })
    const timer = window.setTimeout(fire, Math.max(0, Math.ceil(dueAt - Date.now())))
    const cancel = () => {
      window.clearTimeout(timer)
      detach()
    }
    this.cancelPending = cancel
  }
}
