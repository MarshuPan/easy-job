import { browser, storage } from '#imports'
import { BATCH_REST_WAKE, readBatchRest } from '@/delivery/batchRest'

import type { DurableDeliveryTask } from './deliveryTaskCoordinator'
import { DELIVERY_TASK_STORAGE_KEY } from './deliveryTaskStorage'
import { appendLocalDiagnosticEvent } from './localDiagnosticSink'

type Tasks = Record<string, DurableDeliveryTask>

function activeRests(tasks: Tasks | null) {
  return Object.values(tasks ?? {}).flatMap((task) => {
    const rest = readBatchRest(task?.checkpoint)
    return rest && (task.status === 'running' || task.status === 'waiting-for-page')
      ? [{ task, rest }]
      : []
  })
}

async function notifyPage(tabId: number, runId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const reply = await Promise.race([
      browser.tabs.sendMessage(tabId, { type: BATCH_REST_WAKE, runId }),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), 2000)
      }),
    ])
    if (reply?.type !== BATCH_REST_WAKE) return 'NO_RESPONSE'
    return reply.observed ? 'WAIT_OBSERVED' : 'NO_MATCHING_WAIT'
  } catch {
    return 'CONTENT_UNAVAILABLE'
  } finally {
    clearTimeout(timer)
  }
}

async function notifyDue({ task, rest }: ReturnType<typeof activeRests>[number]) {
  const ownerId = /^boss-tab-(\d+):/.exec(task.workerId ?? '')?.[1]
  const tabs = await browser.tabs.query({ url: ['*://*.zhipin.com/web/geek/job*'] })
  const targets = tabs.filter((tab) => tab.id != null && (!ownerId || ownerId === String(tab.id)))
  const states = await Promise.all(
    targets.map(async (tab) => ({
      tabId: tab.id,
      active: tab.active,
      discarded: tab.discarded,
      frozen: (tab as { frozen?: boolean }).frozen,
      code: tab.discarded ? 'DISCARDED' : await notifyPage(tab.id!, task.runId),
    })),
  )
  await appendLocalDiagnosticEvent({
    stream: 'logs',
    accountUid: task.accountUid,
    event: 'runtime.batch-rest',
    data: {
      taskId: task.runId,
      ...rest,
      lateMs: Math.max(0, Date.now() - rest.dueAt),
      states,
      code: !states.length
        ? 'NO_JOB_TAB'
        : states.some((state) => state.code === 'WAIT_OBSERVED')
          ? 'WAIT_OBSERVED'
          : 'WAITING_FOR_PAGE',
    },
  })
}

/** A single alarm follows the earliest checkpoint. No timer state can start or own a task. */
export function startBatchRestWake() {
  let armedAt: number | undefined
  let revision = 0
  function schedule(tasks: Tasks | null) {
    const deadline = Math.min(...activeRests(tasks).map(({ rest }) => rest.dueAt))
    if (deadline === armedAt) return
    armedAt = deadline
    if (Number.isFinite(deadline)) {
      const when = deadline > Date.now() ? deadline : Date.now() + 60_000
      browser.alarms.create(BATCH_REST_WAKE, { when, periodInMinutes: 1 })
    } else {
      void browser.alarms.clear(BATCH_REST_WAKE)
    }
  }
  async function synchronize(wake: boolean) {
    const before = revision
    const tasks = await storage.getItem<Tasks>(DELIVERY_TASK_STORAGE_KEY)
    if (revision !== before) return
    schedule(tasks)
    if (!wake) return
    await Promise.allSettled(
      activeRests(tasks)
        .filter(({ rest }) => rest.dueAt <= Date.now())
        .map(notifyDue),
    )
  }
  storage.watch<Tasks>(DELIVERY_TASK_STORAGE_KEY, (tasks) => {
    revision++
    schedule(tasks)
  })
  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === BATCH_REST_WAKE) void synchronize(true).catch(() => undefined)
  })
  void synchronize(false).catch(() => undefined)
}
