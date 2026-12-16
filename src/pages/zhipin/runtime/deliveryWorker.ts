import { shallowRef } from 'vue'

import type {
  DeliveryTaskActivePhase,
  DeliveryTaskMutationResult,
  DeliveryTaskTerminalReason,
  DurableDeliveryTask,
} from '@/background/deliveryTaskCoordinator'
import { DELIVERY_WORKER_LEASE_MS } from '@/background/deliveryTaskCoordinator'
import { parseDeliveryConfigSnapshot, type DeliveryConfigSnapshot } from '@/delivery/configSnapshot'
import { type DeliveryCommand } from '@/delivery/lifecycle'
import { counter } from '@/message'
import { startBackgroundKeepAlive } from '@/utils/backgroundKeepAlive'
import { ExtensionRuntimeHealthError } from '@/utils/extensionRuntimeHealth'
import {
  isExtensionContextInvalidatedError,
  isProviderHeartbeatError,
} from '@/utils/providerHealth'

import {
  clearDeliveryTask,
  readDeliveryTask,
  restoreDeliveryTask,
  saveDeliveryTask,
  type DeliveryTask,
} from '../utils/deliveryTask'
import type { DeliveryServices } from './deliveryServices'

export class DeliveryTaskRegistrationConflict extends Error {
  constructor(readonly result: DeliveryTaskMutationResult) {
    super(result.conflict === 'active-run' ? '同一账号已有投递任务在运行' : '投递任务后台登记失败')
  }
}

export class DeliveryOwnershipLost extends Error {
  constructor(readonly result: DeliveryTaskMutationResult) {
    super('投递任务的执行权已变更')
  }
}

export type DeliveryWorker = ReturnType<typeof createDeliveryWorker>
export function createDeliveryWorker(
  services: DeliveryServices,
  getPersistentDeliveryTaskPhase: () => DeliveryTaskActivePhase,
  onBlocked: (retryAt: number) => void,
) {
  const { conf, lifecycle, logBatchDiagnostic, user, summarizeTask } = services
  const deliveryWorkerStorageKey = 'agent-delivery:worker-id'
  // 后台任务和配置一样是跨消息通道的不可变快照；深度代理会让其中的 checkpoint
  // 无法再次 structuredClone（例如暂停后点击继续）。
  const durableDeliveryTask = shallowRef<DurableDeliveryTask | null>(null)
  // 运行快照会跨消息通道 structuredClone，不能被 Vue 深度代理成 reactive 对象。
  const activeDeliveryConfigSnapshot = shallowRef<DeliveryConfigSnapshot | null>(null)
  const deliveryWorkerSessionToken = getOrCreateDeliveryWorkerSessionToken()
  let deliveryWorkerIdPromise: Promise<string> | null = null
  const pendingBackgroundRegistrationTaskId = shallowRef<string | null>(null)
  function getOrCreateDeliveryWorkerSessionToken() {
    const existing = window.sessionStorage.getItem(deliveryWorkerStorageKey)
    if (existing != null && /^[A-Za-z0-9-]{8,80}$/.test(existing)) return existing
    const randomId =
      typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`
    window.sessionStorage.setItem(deliveryWorkerStorageKey, randomId)
    return randomId
  }

  function getDeliveryWorkerId() {
    deliveryWorkerIdPromise ??= counter
      .deliveryWorkerIdentity(deliveryWorkerSessionToken)
      .catch((error) => {
        deliveryWorkerIdPromise = null
        if (error instanceof ExtensionRuntimeHealthError) throw error
        throw new ExtensionRuntimeHealthError('BACKGROUND_UNAVAILABLE')
      })
    return deliveryWorkerIdPromise
  }

  /**
   * 投递运行期间保住 background service worker。
   *
   * 长等待（限速、AI 请求、翻页）期间没有任何 RPC，worker 空闲 30 秒就被回收，
   * 之后写检查点会以心跳超时失败，岗位状态落不了盘。详见 utils/backgroundKeepAlive.ts。
   */
  let backgroundKeepAlive: { stop: () => void } | undefined

  function beginBackgroundKeepAlive() {
    backgroundKeepAlive?.stop()
    backgroundKeepAlive = startBackgroundKeepAlive(() => counter.backgroundTest('success'))
  }

  function endBackgroundKeepAlive() {
    backgroundKeepAlive?.stop()
    backgroundKeepAlive = undefined
  }

  function getCurrentAccountUid() {
    const uid = user.getUserId()
    return uid == null || String(uid).trim().length === 0 ? null : String(uid)
  }

  function readCurrentAccountDeliveryTask() {
    const accountUid = getCurrentAccountUid()
    return accountUid == null ? null : readDeliveryTask(accountUid)
  }

  function setDurableDeliveryTask(task: DurableDeliveryTask | null, requestedTaskId?: string) {
    const current = durableDeliveryTask.value
    if (requestedTaskId != null) {
      if (task != null && task.runId !== requestedTaskId) return
      if (
        current != null &&
        current.runId !== requestedTaskId &&
        readCurrentAccountDeliveryTask()?.id !== requestedTaskId
      )
        return
    }
    // Replies may arrive after a newer pause/release. An old heartbeat must not
    // overwrite the coordinator's newer state in the UI.
    if (
      task != null &&
      current?.runId === task.runId &&
      current.accountUid === task.accountUid &&
      current.revision > task.revision
    ) {
      return
    }
    durableDeliveryTask.value = task
    // 暂停同样要保住快照：继续时这一轮必须沿用开始时的配置，而不是用户暂停期间改过的配置。
    const keepsSnapshot =
      task?.status === 'running' || task?.status === 'waiting-for-page' || task?.status === 'paused'
    activeDeliveryConfigSnapshot.value = keepsSnapshot
      ? parseDeliveryConfigSnapshot(task.configSnapshot)
      : null
  }

  function getExecutionFormData() {
    return activeDeliveryConfigSnapshot.value?.formData ?? conf.formData
  }

  async function hydratePersistentDeliveryTask(command: DeliveryCommand) {
    const accountUid = getCurrentAccountUid()
    if (accountUid == null) return null
    const localTask = readDeliveryTask(accountUid)
    const localSnapshot = activeDeliveryConfigSnapshot.value
    const durableTask = await callDeliveryTaskRpc(() => counter.deliveryTaskRead(accountUid))
    if (!lifecycle.isCurrent(command)) return null
    logBatchDiagnostic('后台投递任务状态已同步', {
      taskId: durableTask?.runId ?? null,
      status: durableTask?.status ?? null,
      phase: durableTask?.phase ?? null,
      revision: durableTask?.revision ?? null,
      taskUpdatedAt: durableTask?.updatedAt ?? null,
      lastWorkerAt: durableTask?.lastWorkerAt ?? null,
      leaseExpiresAt: durableTask?.leaseExpiresAt ?? null,
      localTaskId: localTask?.id ?? null,
      trigger: command.kind,
    })
    const restored = restorePersistentDeliveryTask(durableTask, accountUid)
    if (
      durableTask != null &&
      (durableTask.status === 'running' ||
        durableTask.status === 'waiting-for-page' ||
        durableTask.status === 'paused')
    ) {
      return restored
    }

    if (durableTask == null && localTask != null && localSnapshot != null) {
      // 手动启动已写入本地检查点、但后台登记 RPC 暂时失败时，下一次重连必须拿这份任务重试
      // start。清掉它会让“自动重连”只剩一个空定时器。
      activeDeliveryConfigSnapshot.value = localSnapshot
      return localTask
    }
    if (localTask != null) {
      clearDeliveryTask(localTask.id)
    }
    return null
  }

  function restorePersistentDeliveryTask(task: DurableDeliveryTask | null, accountUid: string) {
    setDurableDeliveryTask(task)
    if (task != null) pendingBackgroundRegistrationTaskId.value = null
    if (task == null || !['running', 'waiting-for-page', 'paused'].includes(task.status))
      return null
    if (activeDeliveryConfigSnapshot.value == null) {
      throw new Error('运行配置快照已失效，请重新开始投递')
    }
    const restored = restoreDeliveryTask(task.checkpoint, accountUid)
    if (restored == null) throw new Error('后台投递检查点已失效，请结束原任务后重新开始')
    return restored
  }

  async function startPersistentDeliveryTask(
    task: DeliveryTask,
    snapshot = activeDeliveryConfigSnapshot.value,
  ) {
    if (snapshot == null) throw new Error('投递运行配置快照无效')
    const workerId = await getDeliveryWorkerId()
    const result = await callDeliveryTaskRpc(() =>
      counter.deliveryTaskStart({
        uid: task.accountUid,
        runId: task.id,
        workerId,
        checkpoint: task,
        configSnapshot: snapshot,
      }),
    )
    if (!result.accepted) {
      throw new DeliveryTaskRegistrationConflict(result)
    }
    setDurableDeliveryTask(result.task, task.id)
    pendingBackgroundRegistrationTaskId.value = null
    beginBackgroundKeepAlive()
  }

  async function claimPersistentDeliveryTask(task: DeliveryTask) {
    const workerId = await getDeliveryWorkerId()
    let result = await callDeliveryTaskRpc(() =>
      counter.deliveryTaskClaim({
        uid: task.accountUid,
        runId: task.id,
        workerId,
      }),
    )
    if (!result.accepted && result.conflict === 'task-missing') {
      await startPersistentDeliveryTask(task)
      result = await callDeliveryTaskRpc(() =>
        counter.deliveryTaskClaim({
          uid: task.accountUid,
          runId: task.id,
          workerId,
        }),
      )
    }
    setDurableDeliveryTask(result.task, task.id)
    if (!result.accepted && result.conflict === 'worker-owned') {
      const retryAt = Math.max(
        Date.now() + 250,
        result.task?.leaseExpiresAt ?? Date.now() + DELIVERY_WORKER_LEASE_MS,
      )
      onBlocked(retryAt)
      logBatchDiagnostic('投递任务等待：其他标签页正在执行', {
        ...summarizeTask(task),
        retryAt,
      })
      return false
    }
    if (!result.accepted) {
      throw new Error('当前投递任务已停止或不存在')
    }
    // 页面重载后的自动恢复走的是 claim 而不是 start（任务还在，只是换了个执行者），
    // 保活必须挂在这里——否则恰恰是重载之后的那一段没有保活，而那正是问题高发段。
    beginBackgroundKeepAlive()
    return true
  }

  async function checkpointPersistentDeliveryTask(task: DeliveryTask) {
    const workerId = await getDeliveryWorkerId()
    const result = await callDeliveryTaskRpc(() =>
      counter.deliveryTaskCheckpoint({
        uid: task.accountUid,
        runId: task.id,
        workerId,
        checkpoint: task,
        phase: getPersistentDeliveryTaskPhase(),
      }),
    )
    setDurableDeliveryTask(result.task, task.id)
    if (!result.accepted) throw new DeliveryOwnershipLost(result)
    return result.task
  }

  async function saveAndCheckpointDeliveryTask(task: DeliveryTask, failureMessage: string) {
    if (!saveDeliveryTask(task, task.id)) throw new Error(failureMessage)
    await checkpointPersistentDeliveryTask(task)
  }

  async function releasePersistentDeliveryTask(task: DeliveryTask) {
    const workerId = await getDeliveryWorkerId()
    const result = await callDeliveryTaskRpc(() =>
      counter.deliveryTaskRelease({
        uid: task.accountUid,
        runId: task.id,
        workerId,
      }),
    )
    endBackgroundKeepAlive()
    setDurableDeliveryTask(result.task, task.id)
  }

  async function terminatePersistentDeliveryTask(
    taskId: string,
    reason: DeliveryTaskTerminalReason,
    message?: string,
  ) {
    const accountUid = getCurrentAccountUid()
    if (accountUid == null) return
    const workerId = await getDeliveryWorkerId()
    const result = await callDeliveryTaskRpc(() =>
      counter.deliveryTaskTerminate({
        uid: accountUid,
        runId: taskId,
        workerId,
        reason,
        message,
      }),
    )
    endBackgroundKeepAlive()
    setDurableDeliveryTask(result.task, taskId)
  }

  async function pausePersistentDeliveryTask(taskId: string) {
    const accountUid = getCurrentAccountUid()
    if (accountUid == null) return
    const workerId = await getDeliveryWorkerId()
    const result = await callDeliveryTaskRpc(() =>
      counter.deliveryTaskPause({ uid: accountUid, runId: taskId, workerId }),
    )
    setDurableDeliveryTask(result.task, taskId)
  }

  async function callDeliveryTaskRpc<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call()
    } catch (error) {
      if (
        error instanceof ExtensionRuntimeHealthError ||
        isProviderHeartbeatError(error) ||
        isExtensionContextInvalidatedError(error)
      ) {
        throw error
      }
      // Coordinator 的业务冲突通过 accepted/conflict 返回；真正抛出的异常意味着 RPC/后台不可用。
      // 统一为运行时故障，确保上层保留本地检查点并重连，而不是把健康任务标成 failed。
      throw new ExtensionRuntimeHealthError('BACKGROUND_UNAVAILABLE')
    }
  }

  return {
    getExecutionFormData,
    durableDeliveryTask,
    getCurrentAccountUid,
    endBackgroundKeepAlive,
    readCurrentAccountDeliveryTask,
    callDeliveryTaskRpc,
    setDurableDeliveryTask,
    getDeliveryWorkerId,
    beginBackgroundKeepAlive,
    saveAndCheckpointDeliveryTask,
    releasePersistentDeliveryTask,
    hydratePersistentDeliveryTask,
    activeDeliveryConfigSnapshot,
    startPersistentDeliveryTask,
    restorePersistentDeliveryTask,
    checkpointPersistentDeliveryTask,
    terminatePersistentDeliveryTask,
    pausePersistentDeliveryTask,
    claimPersistentDeliveryTask,
    pendingBackgroundRegistrationTaskId,
  }
}
