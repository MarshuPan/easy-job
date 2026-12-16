import { onMounted, onUnmounted, ref, watch } from 'vue'

import type { DeliveryTaskActivePhase } from '@/background/deliveryTaskCoordinator'
import { getGreetingMode } from '@/config/greetingMode'
import { decideAcquisition } from '@/delivery/acquisition/decide'
import { readBatchRest, type BatchRest } from '@/delivery/batchRest'
import { buildDeliveryConfigSnapshot, type DeliveryConfigSnapshot } from '@/delivery/configSnapshot'
import { DeliveryResumeScheduler, waitForDeliveryDeadline } from '@/delivery/deadline'
import { type DeliveryCommand, type DeliveryRun } from '@/delivery/lifecycle'
import { counter, probeExtensionRuntimeHealth } from '@/message'
import { clearDeliveryActivity, reportDeliveryWait } from '@/stores/deliveryActivity'
import { jobList } from '@/stores/jobs'
import { SecurityCheckRequiredError } from '@/types/deliverError'
import { AgentMessage } from '@/ui/instrument'
import { delay, getCurDay } from '@/utils'
import { assertBossSecurityCheckClear } from '@/utils/bossPageState'
import {
  ExtensionRuntimeHealthError,
  getExtensionRuntimeHealthDiagnostic,
} from '@/utils/extensionRuntimeHealth'
import { logger } from '@/utils/logger'
import {
  getProviderHeartbeatDiagnostic,
  isExtensionContextInvalidatedError,
  isProviderHeartbeatError,
} from '@/utils/providerHealth'
import {
  formatStorageBytes,
  isStorageQuotaError,
  isStorageUsageOverSoftLimit,
  shouldReportStorageQuota,
  STORAGE_QUOTA_ERROR_MESSAGE,
} from '@/utils/storageQuota'

import { needsCredentialRefresh } from '../utils/credentialAge'
import {
  findNextRunnableTaskStepIndex,
  findNextTaskStepIndexBySource,
  getDeliverableJobs,
  getDeliveryJobKey,
  getDeliveryJobOrder,
  getDeliveryJobSource,
  getTaskStepLabel,
  hasPrefetchableStep,
  summarizePools,
  summarizeTaskSteps,
} from '../utils/deliveryEngine'
import {
  DAILY_DELIVERY_LIMIT,
  getDeliveryLimitSuccess,
  hasDailyDeliveryRemaining,
  inferDeliveryLimitSource,
  setDeliveryLimitSourceOverride,
} from '../utils/deliveryLimit'
import {
  buildDeliveryBatchPlan,
  dedupeDeliverySourcePools,
  selectDeliveryBatch,
} from '../utils/deliveryQueue'
import {
  chooseDeliveryStopReason,
  keepsDeliveryCheckpoint,
  shouldAutoResumeDelivery,
  type DeliveryStopReason,
} from '../utils/deliverySafety'
import {
  clearDeliveryTask,
  DELIVERY_TASK_HEARTBEAT_INTERVAL_MS,
  DELIVERY_TASK_HEARTBEAT_MAX_AGE_MS,
  getFreshDeliveryTaskHeartbeat,
  getCurrentTaskStep,
  readDeliveryTask,
  restoreDeliveryTask,
  saveDeliveryTask,
  touchDeliveryTaskHeartbeat,
  type DeliveryTask,
} from '../utils/deliveryTask'
import { getExpectationLabel } from '../utils/jobExpectations'
import {
  decideRiskBackoff,
  readTodayRecord,
  riskBackoffKey,
  withRiskBackoffStorageTimeout,
} from '../utils/riskBackoff'
import { createDeliveryAcquisition } from './deliveryAcquisition'
import { useDeliveryServices } from './deliveryServices'
import {
  createDeliveryWorker,
  DeliveryTaskRegistrationConflict,
  DeliveryOwnershipLost,
} from './deliveryWorker'
export function useDeliveryRuntime(
  props: Readonly<{ accountReady: boolean; runtimeReady: boolean }>,
) {
  const services = useDeliveryServices()
  const {
    conf,
    lifecycle,
    common,
    activeRun,
    todayData,
    dailyDeliveryLimit,
    log,
    deliver,
    sourceLabelMap,
    controlCommand,
    statistics,
    logBatchDiagnostic,
    page,
    deliveryReconnectRetryMs,
    user,
    summarizeTask,
  } = services
  const worker = createDeliveryWorker(
    services,
    () => activePhase,
    (retryAt) => {
      workerHandoffMessage = '其他标签页正在执行投递'
      scheduleDeliveryResumeAt(retryAt)
    },
  )
  const {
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
  } = worker
  const {
    getConfiguredSourcePool,
    getConfiguredSourceWeight,
    findFirstCredentialBlockedJob,
    refreshCurrentJobListForDetailRecovery,
    ensureJobExpectationsInitialized,
    createCombinedTask,
    persistSearchRotation,
    getValidAutoResumeNavigation,
    isSearchStepLocation,
    resumeNavigationPendingTimeoutMs,
    ensureGroupExpectationStep,
    waitForJobListReady,
    planSupplyRefill,
    restartAcquisitionCycle,
    waitForDeferredAcquisitionSteps,
    getCurrentSearchPoolSize,
    getCurrentJobListSignature,
    prepareStepNavigation,
    navigateToStep,
    markAcquisitionStepUnavailable,
    finishCurrentStep,
    waitForSearchStepReadyAfterNavigation,
    waitForSourceReadyAfterNavigation,
    hasSourceRemaining,
    jumpToTaskPage,
    rotateToNextPool,
    getPendingActiveDeliveryBatchItems,
    deferStaleCredentialJobs,
    warmupDeliveryPool,
    finalizeDrainedPrefetchSteps,
    getSupplyPolicy,
    deliveryQueueBatchSize,
    processedTodayBySource,
    switchToSourceForPrefetch,
    supplyRefillSchedule,
    prefetchCurrentSourceIfLowWater,
    prefetchUnderfilledCurrentSource,
    getPrefetchTaskStep,
    deferAcquisitionStepForRetry,
  } = createDeliveryAcquisition(services, worker, {
    canContinueDeliveryRun,
    scheduleDeliveryResumeAt,
    markTerminalFailure,
    waitForDeliveryDelay,
    flushRunState,
    isMounted: () => runtimeMounted,
  })
  const currentLocalDate = ref(getCurDay())
  const builtInDeliveryStartDelay = 8
  const statisticsRefreshIntervalMs = 60_000
  let resumeDeliveryTaskPromise: Promise<void> | null = null
  type DeliveryRunToken = DeliveryRun
  const pendingManualControl = lifecycle.pendingControl
  const manualControlStorageKey = 'agent-delivery:manual-control'
  watch(
    pendingManualControl,
    (control) => {
      try {
        if (control == null) window.sessionStorage.removeItem(manualControlStorageKey)
        else window.sessionStorage.setItem(manualControlStorageKey, JSON.stringify(control))
      } catch (error) {
        logger.warn('保存投递控制意图失败', error)
      }
    },
    { flush: 'sync' },
  )
  /** 当前执行阶段，仅用于后台检查点上报。 */
  let activePhase: DeliveryTaskActivePhase = 'acquiring'
  /**
   * 本次运行的终止原因。这四种情况互斥且有优先级，以前是四个独立布尔，
   * 退出时再用一串三元把它们推导回一个原因——那个推导才是真正的状态，这里直接持有它。
   */
  let stopReason: DeliveryStopReason | null = null
  let terminalFailureMessage: string | null = null
  /**
   * 未取得或已失去后台执行权。此时页面只能退出，不能改写其他页面的任务状态。
   */
  let workerHandoffMessage: string | null = null

  function requestDeliveryStop(reason: DeliveryStopReason, message?: string) {
    clearDeliveryActivity()
    stopReason = chooseDeliveryStopReason(stopReason, reason)
    lifecycle.interrupt()
    if (reason === 'terminal-error') terminalFailureMessage ??= message ?? '投递任务发生运行错误'
  }
  const resumeScheduler = new DeliveryResumeScheduler()
  function acquireDeliveryRun() {
    if (!runtimeMounted || common.deliverLock) return null
    const token = lifecycle.acquire()
    if (token == null) return null
    activePhase = 'acquiring'
    common.deliverLock = true
    common.deliverStop = false
    stopReason = null
    terminalFailureMessage = null
    workerHandoffMessage = null
    return token
  }

  function ownsDeliveryRun(token: DeliveryRunToken) {
    return activeRun.value === token
  }

  function canContinueDeliveryRun(token: DeliveryRunToken) {
    return (
      runtimeMounted &&
      ownsDeliveryRun(token) &&
      !token.abort.signal.aborted &&
      stopReason == null &&
      !common.deliverStop
    )
  }

  function setDeliveryPhase(token: DeliveryRunToken, phase: DeliveryTaskActivePhase) {
    if (ownsDeliveryRun(token)) activePhase = phase
  }

  function releaseDeliveryRun(token: DeliveryRunToken) {
    if (!ownsDeliveryRun(token)) return
    common.deliverLock = false
    jobList.setDeliveryPoolCaptureEnabled(false)
    lifecycle.release(token)
  }

  function waitForDeliveryDelay(seconds: number) {
    return delay(seconds, activeRun.value?.abort.signal)
  }
  let statisticsRefreshTimer: number | undefined
  let statisticsRefreshDisabled = false
  let statisticsReadyForDelivery = false
  let statisticsRefreshPromise: Promise<boolean> | null = null
  let runtimeMounted = false
  let operationRuntimeActivated = false

  onMounted(() => {
    runtimeMounted = true
    statisticsRefreshDisabled = false
    if (pendingManualControl.value == null) {
      try {
        const saved = JSON.parse(window.sessionStorage.getItem(manualControlStorageKey) ?? 'null')
        if (
          saved != null &&
          saved.accountUid === getCurrentAccountUid() &&
          (saved.kind === 'pause' || saved.kind === 'stop') &&
          (saved.taskId == null || typeof saved.taskId === 'string')
        ) {
          pendingManualControl.value = saved
        }
      } catch (error) {
        logger.warn('读取投递控制意图失败', error)
      }
    }
    jobList.setDeliveryPoolCaptureEnabled(false)

    if (props.accountReady) activateOperationRuntime()
  })

  watch(
    () => props.accountReady,
    (ready) => {
      if (ready && runtimeMounted) activateOperationRuntime()
    },
  )

  watch(
    () => props.runtimeReady,
    (ready) => {
      if (!ready || !props.accountReady || !runtimeMounted) return
      if (operationRuntimeActivated) void resumeDeliveryTask('runtime-ready')
      else activateOperationRuntime()
    },
  )

  function activateOperationRuntime() {
    if (operationRuntimeActivated) return
    operationRuntimeActivated = true
    window.addEventListener('focus', handleStatisticsFocus)
    document.addEventListener('visibilitychange', handleStatisticsVisibilityChange)
    statisticsRefreshTimer = window.setInterval(
      requestStatisticsRefresh,
      statisticsRefreshIntervalMs,
    )
    requestStatisticsRefresh()
    void resumeDeliveryTask('mounted').catch((error) => {
      logger.warn('读取后台投递任务失败，等待运行时恢复后重试', error)
    })
  }

  onUnmounted(() => {
    runtimeMounted = false
    if (activeRun.value != null) {
      requestDeliveryStop('runtime-reconnect')
      common.deliverStop = true
      jobList.setDeliveryPoolCaptureEnabled(false)
    }
    lifecycle.detach()
    resumeScheduler.cancel()
    endBackgroundKeepAlive()
    stopStatisticsRefresh()
  })

  function stopStatisticsRefresh() {
    window.removeEventListener('focus', handleStatisticsFocus)
    document.removeEventListener('visibilitychange', handleStatisticsVisibilityChange)
    if (statisticsRefreshTimer != null) {
      window.clearInterval(statisticsRefreshTimer)
      statisticsRefreshTimer = undefined
    }
  }

  async function refreshStatisticsForCurrentDate() {
    if (statisticsRefreshDisabled) return false
    if (statisticsRefreshPromise != null) return statisticsRefreshPromise

    const refreshPromise = (async () => {
      currentLocalDate.value = getCurDay()
      try {
        await statistics.updateStatistics()
        statisticsReadyForDelivery = true
        return true
      } catch (error) {
        statisticsReadyForDelivery = false
        if (isExtensionContextInvalidatedError(error)) {
          statisticsRefreshDisabled = true
          common.deliverStop = true
          stopStatisticsRefresh()
          return false
        }
        logger.warn('刷新当日统计失败，已保留当前页面内存统计', error)
        return false
      } finally {
        currentLocalDate.value = getCurDay()
      }
    })()
    statisticsRefreshPromise = refreshPromise
    try {
      return await refreshPromise
    } finally {
      if (statisticsRefreshPromise === refreshPromise) statisticsRefreshPromise = null
    }
  }

  function requestStatisticsRefresh() {
    if (statisticsRefreshDisabled) return
    void refreshStatisticsForCurrentDate()
  }

  function handleStatisticsFocus() {
    requestStatisticsRefresh()
  }

  function handleStatisticsVisibilityChange() {
    if (document.visibilityState === 'visible') requestStatisticsRefresh()
  }

  function clearScheduledDeliveryResume() {
    resumeScheduler.cancel()
  }

  async function pauseDeliver() {
    await applyManualControl('pause')
  }

  async function stopDeliver() {
    await applyManualControl('stop')
  }

  async function applyManualControl(kind: 'pause' | 'stop', pending = pendingManualControl.value) {
    const command = lifecycle.begin(kind)
    if (command == null) return false
    const accountUid = pending?.accountUid ?? getCurrentAccountUid()
    requestDeliveryStop(kind === 'pause' ? 'manual-pause' : 'manual-stop')
    common.deliverStop = true
    jobList.setDeliveryPoolCaptureEnabled(false)
    clearScheduledDeliveryResume()
    const control = { kind, accountUid: accountUid ?? '', taskId: pending?.taskId }
    pendingManualControl.value = control
    logBatchDiagnostic(kind === 'pause' ? '用户暂停投递' : '用户手动停止投递', {
      command: kind,
      taskId: control.taskId ?? readCurrentAccountDeliveryTask()?.id ?? null,
      executionActive: activeRun.value != null,
      page: Number(page.value.page) || null,
      listLength: jobList._list.value.length,
      success: todayData.success,
      total: todayData.total,
    })
    return lifecycle.serialize(command, async () => {
      // Stopping ownership remains held until all in-flight work has recorded its result.
      await lifecycle.drain()
      if (!lifecycle.isCurrent(command)) return false
      await flushRunState(kind === 'pause' ? '用户暂停投递' : '用户手动停止')
      if (!lifecycle.isCurrent(command)) return false
      const task = accountUid == null ? null : readDeliveryTask(accountUid)
      control.taskId ??= task?.id ?? durableDeliveryTask.value?.runId
      if (accountUid == null) {
        pendingManualControl.value = null
        return true
      }
      try {
        // A user may pause while the initial background read is still in flight.
        // Resolve the authoritative identity before declaring that there is no task.
        if (control.taskId == null) {
          const backgroundTask = await callDeliveryTaskRpc(() =>
            counter.deliveryTaskRead(accountUid),
          )
          if (!lifecycle.isCurrent(command)) return false
          setDurableDeliveryTask(backgroundTask)
          control.taskId = backgroundTask?.runId
        }
        if (control.taskId == null) {
          pendingManualControl.value = null
          return true
        }
        const workerId = await getDeliveryWorkerId()
        if (!lifecycle.isCurrent(command)) return false
        const result = await callDeliveryTaskRpc(() =>
          kind === 'pause'
            ? counter.deliveryTaskPause({ uid: accountUid, runId: control.taskId!, workerId })
            : counter.deliveryTaskTerminate({
                uid: accountUid,
                runId: control.taskId!,
                workerId,
                reason: 'manual-stop',
                message: '用户手动停止投递',
              }),
        )
        if (!lifecycle.isCurrent(command)) return false
        setDurableDeliveryTask(result.task, control.taskId)
        endBackgroundKeepAlive()
        if (
          (kind === 'stop' && result.accepted) ||
          result.conflict === 'task-terminal' ||
          result.conflict === 'task-missing'
        )
          clearDeliveryTask(control.taskId)
        pendingManualControl.value = null
        logBatchDiagnostic('投递控制操作已完成', {
          command: kind,
          taskId: control.taskId,
          accepted: result.accepted,
          conflict: result.conflict ?? null,
          executionActive: activeRun.value != null,
        })
        return true
      } catch (error) {
        if (!lifecycle.isCurrent(command)) return false
        logBatchDiagnostic(kind === 'pause' ? '暂停投递等待后台重连' : '结束投递等待后台重连', {
          taskId: control.taskId,
          error: error instanceof Error ? error.message : String(error),
        })
        scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
        AgentMessage.info(
          kind === 'pause'
            ? '插件后台暂时不可用，暂停状态将在连接恢复后保存'
            : '插件后台暂时不可用，结束状态将在连接恢复后保存',
        )
        return false
      }
    })
  }

  async function retryPendingManualControl() {
    const pending = pendingManualControl.value
    if (pending == null) return true
    return await applyManualControl(pending.kind, pending)
  }

  async function resumeFromPause() {
    if (common.deliverLock || pendingManualControl.value != null) return
    const command = lifecycle.begin('resume')
    if (command == null) return
    const accountUid = getCurrentAccountUid()
    const taskId = durableDeliveryTask.value?.runId
    const resumed = await lifecycle.serialize(command, async () => {
      if (accountUid == null || taskId == null) {
        AgentMessage.warning('没有可继续的投递任务')
        return false
      }
      if (restoreDeliveryTask(durableDeliveryTask.value?.checkpoint, accountUid) == null) {
        logBatchDiagnostic('继续投递失败：后台检查点无效', { taskId })
        AgentMessage.error('投递检查点已失效，请重新开始')
        return false
      }
      try {
        const workerId = await getDeliveryWorkerId()
        if (!lifecycle.isCurrent(command)) return false
        const result = await callDeliveryTaskRpc(() =>
          counter.deliveryTaskResume({ uid: accountUid, runId: taskId, workerId }),
        )
        if (!lifecycle.isCurrent(command)) return false
        setDurableDeliveryTask(result.task, taskId)
        if (!result.accepted) {
          logBatchDiagnostic('继续投递未被接受', { taskId, conflict: result.conflict ?? null })
          AgentMessage.warning(
            result.conflict === 'worker-owned'
              ? '另一个标签页正在执行这个任务'
              : '任务已结束，请重新开始',
          )
          return false
        }
        beginBackgroundKeepAlive()
        logBatchDiagnostic('用户继续投递', { taskId })
        stopReason = null
        common.deliverStop = false
        return true
      } catch (error) {
        if (!lifecycle.isCurrent(command)) return false
        logBatchDiagnostic('继续投递等待后台重连', {
          taskId,
          error: error instanceof Error ? error.message : String(error),
        })
        AgentMessage.info('插件后台暂时不可用，请稍后再次继续')
        return false
      }
    })
    if (resumed && !common.deliverStop && runtimeMounted) await resumeDeliveryTask('manual-resume')
  }

  /**
   * 模型不可用时暂停整轮。
   *
   * 批次结果有三个出口（页面批次、混合投递池、恢复批次），抽成一处是因为它们已经漂移过一次：
   * 只改了其中一个，运行从另一个走掉，任务被释放成 waiting-for-page 而不是 paused，
   * 检查点没保住。
   */
  async function pauseForUnavailableAi(task: DeliveryTask, fallbackMessage: string) {
    const message = deliver.terminalError || fallbackMessage
    const attempts = task.aiUnavailableAttempts ?? 0
    const cooldown = [60_000, 120_000, 300_000][attempts]
    if (cooldown != null) {
      task.aiUnavailableAttempts = attempts + 1
      task.retryAt = Date.now() + cooldown
      task.interruption = { reason: 'ai-retry', message }
      requestDeliveryStop('ai-retry', message)
      common.deliverStop = true
      await saveAndCheckpointDeliveryTask(task, 'AI 冷却重试检查点写入失败')
      reportDeliveryWait(`AI 服务不可用，自动重试 ${attempts + 1}/3`, cooldown)
      log.info(
        '投递任务',
        `AI 服务暂时不可用，${cooldown / 1000} 秒后自动继续（${attempts + 1}/3）；未投岗位已保留。原因：${message}`,
        'warning',
      )
      logBatchDiagnostic('AI 服务自动恢复已安排', {
        reason: 'ai-retry',
        retryAt: task.retryAt,
        attempt: attempts + 1,
      })
      return message
    }
    requestDeliveryStop('ai-unavailable', message)
    common.deliverStop = true
    delete task.retryAt
    task.interruption = { reason: 'ai-unavailable', message }
    await saveAndCheckpointDeliveryTask(task, 'AI 暂停检查点写入失败')
    log.info(
      '投递任务',
      `AI 服务自动重试已用完，投递已暂停；检查模型服务后可继续。原因：${message}`,
      'warning',
    )
    return message
  }

  function pauseForUnavailableSession(fallbackMessage: string) {
    const message = deliver.terminalError || fallbackMessage
    requestDeliveryStop('session-unavailable', message)
    common.deliverStop = true
    return message
  }

  function pauseForSecurityCheck(fallbackMessage = 'BOSS 页面需要完成安全校验，投递已暂停') {
    const message = deliver.terminalError || fallbackMessage
    requestDeliveryStop('security-check', message)
    common.deliverStop = true
    log.info('投递任务', `${message}；投递已暂停，未处理岗位和批次进度已保留`, 'warning')
    AgentMessage.warning(message)
    return message
  }

  async function deferForSourceRetry(
    task: DeliveryTask,
    fallbackMessage: string,
    retryDelayMs = 60_000,
  ) {
    const message = deliver.terminalError || fallbackMessage
    const retryAt = Date.now() + retryDelayMs
    reportDeliveryWait('来源暂时不可用，自动重试', retryDelayMs)
    task.retryAt = retryAt
    task.interruption = { reason: 'source-retry', message }
    requestDeliveryStop('source-retry', message)
    common.deliverStop = true
    await saveAndCheckpointDeliveryTask(task, '来源级重试检查点写入失败')
    scheduleDeliveryResumeAt(retryAt)
    return message
  }

  /**
   * 命中频率限制之后怎么退。
   *
   * 三个批次出口都走这一个入口，理由和 pauseForUnavailableAi 一样：上一次 AI 失败就是因为
   * 三个出口只改了两个，运行从没改的那个走掉，检查点没保住。
   *
   * 冷却而不是重试：被限流说明这一段行为已经被判定成异常，等一会儿接着投等于拿后面的岗位
   * 去验证同一个判定。冷却时长长于会话间隔，回来时节奏曲线也已经重置成「刚开工」。
   */
  async function backOffForRateLimit(task?: DeliveryTask) {
    const today = getCurDay()
    const uid = getCurrentAccountUid()
    const stored = await withRiskBackoffStorageTimeout(
      counter.storageGet<unknown>(riskBackoffKey, null),
      null,
    )
    const all = (stored != null && typeof stored === 'object' ? stored : {}) as Record<
      string,
      unknown
    >
    const record = readTodayRecord(uid == null ? null : all[String(uid)], today)
    const hits = record.hits + 1
    const decision = decideRiskBackoff(hits)
    if (uid != null) {
      await withRiskBackoffStorageTimeout(
        counter.storageSet(riskBackoffKey, {
          ...all,
          [String(uid)]: { date: today, hits, lastHitAt: Date.now() },
        }),
        true,
      )
    }
    // 记账与提示不能影响退避本身。这条路径的失效方向必须是「少记一笔」，
    // 绝不能因为一次日志或额度写入出错，就让本该暂停的任务被外层当成运行异常而终止——
    // 那会连检查点一起清掉，比不退避更糟。
    try {
      logBatchDiagnostic('触发频率限制，进入退避', {
        hitsToday: hits,
        action: decision.action,
        coolDownMs: decision.coolDownMs,
        dailyLimit: DAILY_DELIVERY_LIMIT,
      })
      log.info('平台限流', decision.message, 'warning')
      AgentMessage.warning(decision.message)
    } catch (error) {
      logger.warn('退避记账失败，不影响暂停本身', { error })
    }
    requestDeliveryStop('rate-limited', decision.message)
    common.deliverStop = true
    const retryAt = Date.now() + decision.coolDownMs
    if (task != null) {
      task.retryAt = retryAt
      await saveAndCheckpointDeliveryTask(task, '频率限制冷却检查点写入失败')
    }
    scheduleDeliveryResumeAt(retryAt)
    return decision.message
  }

  function markTerminalFailure(message: string) {
    requestDeliveryStop('terminal-error', message)
    common.deliverStop = true
  }

  /** 一次故障段最多真实刷新几次列表，之后让来源级任务退避。 */
  const maxDetailRefusalRecoveries = 3
  const detailSourceRetryDelayMs = 60_000

  /**
   * 详情接口连着拒了三个岗位之后怎么办。
   *
   * 之前是直接收工，于是用户每投十几个就得手动点一次继续——而手动继续做的事，无非是把
   * 列表页重抓一遍。这里就直接做那件事：把 poolWarmup 打回未完成，上层下一轮会重新导航、
   * 重新抓页、拿到一批新的 securityId，然后接着投。
   *
   * 日志不足以判断平台为什么拒绝详情请求，但能确认重新抓取列表后可以继续。因此恢复策略只
   * 依赖这个已观察到的行为，不把某一种平台内部机制写死在客户端。
   *
   * 但要数着来。真出了系统性问题（登录态没了、接口改了），重抓多少次都一样，那时候停才对。
   */
  async function recoverFromDetailRefusal(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    message: string,
  ) {
    // 凭据放久了是预期内的，插件本地判断、一个请求都不发。它不能和 BOSS 真的拒绝详情请求
    // 共用「最多重抓 3 次」的额度——真机上长时间暂停后，额度全被过期岗位用光，平白退避一分钟。
    const blockedJob = findFirstCredentialBlockedJob(task)
    // 记录的原因不一定可靠（跨版本、跨标签页合并过），凭据放了多久是直接证据。
    const credentialsStale =
      blockedJob != null &&
      (blockedJob.credentialRefreshReason === 'credentials-stale' ||
        needsCredentialRefresh(blockedJob))
    if (!credentialsStale) {
      task.detailRecoveryAttempts = Math.max(0, task.detailRecoveryAttempts ?? 0) + 1
    }
    if ((task.detailRecoveryAttempts ?? 0) > maxDetailRefusalRecoveries) {
      const msg = `岗位来源刷新连续失败，已保留 FIFO 批次，稍后自动重试：${message}`
      await deferForSourceRetry(task, msg, detailSourceRetryDelayMs)
      logBatchDiagnostic('岗位来源刷新失败，进入来源级自动重试', {
        ...summarizeTask(task),
        recoveries: maxDetailRefusalRecoveries,
        retryAt: task.retryAt,
        message,
      })
      AgentMessage.warning(msg)
      return false
    }

    let refreshed = false
    do {
      const currentRefresh = await refreshCurrentJobListForDetailRecovery(task, runToken)
      if (!currentRefresh) {
        task.detailRecoveryAttempts = maxDetailRefusalRecoveries
        return recoverFromDetailRefusal(task, runToken, `列表刷新失败；${message}`)
      }
      refreshed = true
    } while (findFirstCredentialBlockedJob(task) != null && canContinueDeliveryRun(runToken))
    if (!refreshed || !canContinueDeliveryRun(runToken)) return false
    task.poolWarmup = { completed: false, attemptedStepIndexes: [], lowWaterArmed: false }
    await saveAndCheckpointDeliveryTask(task, '详情接口恢复检查点写入失败')
    logBatchDiagnostic('详情接口连续被拒，重抓列表后继续', {
      ...summarizeTask(task),
      recovery: task.detailRecoveryAttempts,
      maxRecoveries: maxDetailRefusalRecoveries,
      credentialsStale,
      message,
    })
    return true
  }

  function scheduleDeliveryResumeAt(retryAt: number) {
    if (!runtimeMounted) return
    if (
      (stopReason === 'manual-stop' || stopReason === 'manual-pause') &&
      pendingManualControl.value == null
    )
      return
    activePhase = 'waiting'
    resumeScheduler.schedule(retryAt, () => {
      if (!runtimeMounted) return
      const trigger = stopReason === 'runtime-reconnect' ? 'runtime-reconnect' : 'acquisition-retry'
      void resumeDeliveryTask(trigger).finally(() => {
        // 停止原因互斥，等待重连时不可能同时是手动停止，无需再排除后者。
        if (stopReason === 'runtime-reconnect' && readCurrentAccountDeliveryTask() != null) {
          scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
        }
      })
    })
  }

  async function assertDeliveryRuntimeHealthy(
    phase: string,
    detail: Record<string, unknown>,
    logSuccess = false,
  ) {
    try {
      const health = await probeExtensionRuntimeHealth()
      if (logSuccess) {
        logBatchDiagnostic('投递运行时检查通过', {
          ...detail,
          phase,
          ...health,
        })
      }
      return health
    } catch (error) {
      logBatchDiagnostic('投递运行时检查失败：执行端等待重连', {
        ...detail,
        phase,
        ...getRuntimeCommunicationDiagnostic(error),
        nextAction: '刷新或重新打开 BOSS 页面后自动继续',
      })
      throw error
    }
  }

  function getRuntimeCommunicationDiagnostic(error: unknown) {
    if (error instanceof ExtensionRuntimeHealthError) {
      return getExtensionRuntimeHealthDiagnostic(error)
    }
    return {
      ...getProviderHeartbeatDiagnostic(error),
      code: isProviderHeartbeatError(error)
        ? 'CONTENT_SCRIPT_UNAVAILABLE'
        : 'UNKNOWN_RUNTIME_HEALTH_ERROR',
      runtimeHealth: false,
    }
  }

  function getRuntimeCommunicationMessage(error: unknown) {
    if (error instanceof ExtensionRuntimeHealthError) return error.message
    return '插件页面通信已失效，请关闭当前 BOSS 标签页并重新打开后再开始投递'
  }

  async function startBatch() {
    if (!props.accountReady) {
      logBatchDiagnostic('开始投递等待：账号与配置尚未初始化')
      AgentMessage.info('账号与配置正在初始化，请稍候')
      return
    }
    if (common.deliverLock || pendingManualControl.value != null) {
      logBatchDiagnostic('开始投递等待旧执行退出', {
        executionActive: activeRun.value != null,
        deliverLock: common.deliverLock,
        deliverStop: common.deliverStop,
        command: controlCommand.value?.kind ?? null,
        stopReason,
      })
      return
    }
    const command = lifecycle.begin('start')
    if (command == null) return
    const runToken = acquireDeliveryRun()
    if (runToken == null) {
      lifecycle.complete(command)
      return
    }
    let recoverExistingTask = false
    try {
      logBatchDiagnostic('开始投递准备：核对后台任务')
      const prepared = await lifecycle.serialize(command, () =>
        prepareDeliveryTask(runToken, command),
      )
      if (prepared != null && canContinueDeliveryRun(runToken)) {
        if (prepared.kind === 'recover') recoverExistingTask = true
        else await runDeliveryTask(prepared.task, runToken)
      }
    } finally {
      if (!runtimeMounted && stopReason === 'runtime-reconnect') {
        const task = readCurrentAccountDeliveryTask()
        if (task != null) await releasePersistentDeliveryTask(task).catch(() => undefined)
      }
      releaseDeliveryRun(runToken)
    }
    if (recoverExistingTask && runtimeMounted && !common.deliverStop)
      await resumeDeliveryTask('manual-start')
  }

  type PreparedDeliveryStart = { kind: 'new'; task: DeliveryTask } | { kind: 'recover' }

  async function prepareDeliveryTask(
    runToken: DeliveryRunToken,
    command: DeliveryCommand,
  ): Promise<PreparedDeliveryStart | undefined> {
    try {
      await hydratePersistentDeliveryTask(command)
    } catch (error) {
      if (!canContinueDeliveryRun(runToken)) return
      logBatchDiagnostic('开始投递等待：后台任务状态暂不可用', {
        error: error instanceof Error ? error.message : String(error),
      })
      AgentMessage.error('无法确认后台投递任务，请稍后重试')
      return
    }
    if (!canContinueDeliveryRun(runToken)) return
    const existing = durableDeliveryTask.value
    if (existing != null && ['running', 'waiting-for-page', 'paused'].includes(existing.status)) {
      logBatchDiagnostic('开始投递沿用后台已有任务', {
        taskId: existing.runId,
        status: existing.status,
        revision: existing.revision,
      })
      return { kind: 'recover' }
    }
    if (!(await refreshStatisticsForCurrentDate())) {
      logBatchDiagnostic('开始投递被拦截：当日统计暂不可用')
      AgentMessage.info('当日投递统计暂不可用，请稍后重试')
      return
    }
    if (!canContinueDeliveryRun(runToken)) return
    if (!hasDailyDeliveryRemaining(todayData)) {
      logBatchDiagnostic('开始投递被拦截：今日额度已完成', {
        dailyLimit: DAILY_DELIVERY_LIMIT,
        success: todayData.success,
        total: todayData.total,
      })
      AgentMessage.info(`今日投递已达到 ${DAILY_DELIVERY_LIMIT}`)
      return
    }
    await warnIfStorageNearQuota()
    if (!canContinueDeliveryRun(runToken)) return
    const aiRuntime = await ensureEnabledAiTasksReady()
    if (!canContinueDeliveryRun(runToken)) return
    if (aiRuntime == null) return
    let task: DeliveryTask | null
    try {
      // 初始化只发生在启动路径，且必须在任务登记到后台之前完成。
      if (!(await ensureJobExpectationsInitialized(runToken))) {
        throw new Error('求职期望初始化保存失败')
      }
      if (!canContinueDeliveryRun(runToken)) return
      task = await createCombinedTask()
      if (!canContinueDeliveryRun(runToken)) return
    } catch (error) {
      logBatchDiagnostic('开始投递被拦截：求职期望读取失败', {
        error: error instanceof Error ? error.message : String(error),
      })
      AgentMessage.error('求职期望读取失败，请稍后重试')
      return
    }
    if (task == null) {
      logBatchDiagnostic('开始投递被拦截：没有可用岗位来源', {
        searchSuccess: getDeliveryLimitSuccess(todayData, 'search'),
        searchEnabled: conf.formData.jobSources?.searchEnabled ?? true,
        searchWeight: getConfiguredSourceWeight('search'),
        groupSuccess: getDeliveryLimitSuccess(todayData, 'group'),
        recommendEnabled: conf.formData.jobSources?.recommendEnabled ?? true,
        enabledExpectIds: conf.formData.jobSources?.enabledExpectIds ?? null,
        groupWeight: getConfiguredSourceWeight('group'),
      })
      AgentMessage.info('请至少开启一个有效岗位来源，并确认来源比例大于 0')
      return
    }
    try {
      await assertDeliveryRuntimeHealthy('手动启动投递前', summarizeTask(task), true)
    } catch (error) {
      AgentMessage.error(getRuntimeCommunicationMessage(error))
      return
    }
    if (!canContinueDeliveryRun(runToken)) return
    let configSnapshot: DeliveryConfigSnapshot
    try {
      configSnapshot = buildDeliveryConfigSnapshot(
        conf.formData,
        aiRuntime.readiness.configRevision,
      )
    } catch (error) {
      logBatchDiagnostic('创建投递任务失败：运行配置读取失败', {
        ...summarizeTask(task),
        error: error instanceof Error ? error.message : String(error),
      })
      AgentMessage.error('投递配置读取失败，请重试')
      return
    }
    logBatchDiagnostic('创建投递任务', {
      ...summarizeTask(task),
      steps: summarizeTaskSteps(task),
    })
    const replacedTaskId = readCurrentAccountDeliveryTask()?.id ?? null
    if (!saveDeliveryTask(task, replacedTaskId)) {
      logBatchDiagnostic('创建投递任务失败：持久任务已变化', summarizeTask(task))
      return
    }
    activeDeliveryConfigSnapshot.value = configSnapshot
    try {
      await startPersistentDeliveryTask(task, configSnapshot)
    } catch (error) {
      if (!canContinueDeliveryRun(runToken)) return
      if (
        error instanceof DeliveryTaskRegistrationConflict &&
        error.result.task?.accountUid === task.accountUid
      ) {
        const actualTask = error.result.task
        restorePersistentDeliveryTask(actualTask, task.accountUid)
        logBatchDiagnostic('开始投递同步后台竞争任务', {
          requestedTaskId: task.id,
          taskId: actualTask.runId,
          status: actualTask.status,
          revision: actualTask.revision,
          conflict: error.result.conflict,
          leaseExpiresAt: actualTask.leaseExpiresAt ?? null,
        })
        if (['running', 'waiting-for-page', 'paused'].includes(actualTask.status)) {
          return { kind: 'recover' }
        }
      }
      if (
        error instanceof ExtensionRuntimeHealthError ||
        isProviderHeartbeatError(error) ||
        isExtensionContextInvalidatedError(error)
      ) {
        pendingBackgroundRegistrationTaskId.value = task.id
        requestDeliveryStop('runtime-reconnect')
        scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
        logBatchDiagnostic('创建投递任务等待：后台连接暂时中断，保留本地检查点', {
          ...summarizeTask(task),
          error: error instanceof Error ? error.message : String(error),
        })
        AgentMessage.info('插件后台正在重连，投递任务会自动继续')
        return
      }
      clearDeliveryTask(task.id)
      logBatchDiagnostic('创建投递任务失败：后台任务登记失败', {
        ...summarizeTask(task),
        error: error instanceof Error ? error.message : String(error),
      })
      AgentMessage.error(error instanceof Error ? error.message : '投递任务启动失败')
      return
    }
    if (!canContinueDeliveryRun(runToken)) return
    jobList.setDeliveryPoolCaptureEnabled(true)
    await persistSearchRotation(task)
    if (!canContinueDeliveryRun(runToken)) return
    return { kind: 'new', task }
  }

  /**
   * 投递开始前检查一次存储用量。写满配额后投递记录、投递池和统计都会停止落盘，
   * 而失败路径全部是降级继续，用户不会看到硬报错——所以要在开始前就提醒。
   * 这里只提醒不阻断：是否清理由用户决定，自动裁剪用户数据风险更高。
   */
  async function warnIfStorageNearQuota() {
    try {
      const usage = await counter.storageUsage()
      if (
        usage == null ||
        usage.quotaBytes == null ||
        !isStorageUsageOverSoftLimit(usage.bytesInUse, usage.quotaBytes)
      )
        return
      const detail = `${formatStorageBytes(usage.bytesInUse)} / ${formatStorageBytes(usage.quotaBytes)}`
      logBatchDiagnostic('扩展本地存储接近上限', {
        bytesInUse: usage.bytesInUse,
        quotaBytes: usage.quotaBytes,
        nextAction: '建议在运行日志或投递记录中清理历史数据',
      })
      if (shouldReportStorageQuota()) {
        AgentMessage.warning(`扩展本地存储已用 ${detail}，建议清理历史投递记录后再继续`)
      }
    } catch (error) {
      logger.warn('读取扩展存储用量失败，已跳过配额检查', error)
    }
  }

  async function flushRunState(reason = '未指定') {
    await flushRunStatePart('投递池', () => jobList.flushSourcePools(), reason)
    await flushRunStatePart('统计', () => statistics.flush(), reason)
    await flushRunStatePart('日志', () => log.flush(), reason)
  }

  async function flushRunStatePart(target: string, flush: () => Promise<unknown>, reason: string) {
    try {
      await flush()
    } catch (error) {
      const diagnostic = {
        ...getProviderHeartbeatDiagnostic(error),
        firstJobId: jobList._list.value[0]?.encryptJobId ?? '',
        listLength: jobList._list.value.length,
        page: Number(page.value.page) || null,
        reason,
        target,
      }
      logBatchDiagnostic('运行状态保存失败，已保留当前页面内存状态', diagnostic)
      logger.warn('运行状态保存失败，已降级继续', diagnostic)
      // 同上：配额写满时日志也写不进去，只能直接提示用户。
      if (isStorageQuotaError(error) && shouldReportStorageQuota()) {
        AgentMessage.error(STORAGE_QUOTA_ERROR_MESSAGE)
      }
    }
  }

  async function resumeDeliveryTask(trigger = 'unknown') {
    if (!runtimeMounted) return
    if (!(await retryPendingManualControl())) return
    if (!runtimeMounted) return
    if (resumeDeliveryTaskPromise != null) {
      const task = readCurrentAccountDeliveryTask()
      if (task != null) {
        logBatchDiagnostic('恢复投递任务跳过：已有恢复流程运行中', {
          ...summarizeTask(task),
          trigger,
        })
      }
      return resumeDeliveryTaskPromise
    }

    const command = lifecycle.begin('recover')
    if (command == null) return
    resumeDeliveryTaskPromise = resumeDeliveryTaskOnce(trigger, command)
    try {
      await resumeDeliveryTaskPromise
    } finally {
      lifecycle.complete(command)
      resumeDeliveryTaskPromise = null
    }
  }

  async function resumeDeliveryTaskOnce(trigger: string, command: DeliveryCommand) {
    if (!lifecycle.isCurrent(command)) return
    if (common.deliverLock) {
      scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
      return
    }
    if (!common.deliverLock) {
      try {
        await hydratePersistentDeliveryTask(command)
      } catch (error) {
        logBatchDiagnostic('恢复投递任务等待：后台任务状态暂不可用', {
          trigger,
          error: error instanceof Error ? error.message : String(error),
        })
        scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
        return
      }
    }
    if (!lifecycle.isCurrent(command)) return
    const task = readCurrentAccountDeliveryTask()
    if (task == null) return
    // paused 只允许 resumeFromPause 显式转换为 running。页面挂载、focus 或 runtime-ready
    // 都只能恢复它的检查点和界面，不能把用户暂停的任务自动接管，也不能清掉本地任务。
    if (durableDeliveryTask.value?.status === 'paused') return
    if (!props.runtimeReady) {
      logBatchDiagnostic('投递任务等待：岗位页面尚未就绪', {
        ...summarizeTask(task),
        trigger,
      })
      return
    }
    if (!statisticsReadyForDelivery && !(await refreshStatisticsForCurrentDate())) {
      logBatchDiagnostic('恢复投递任务等待：当日统计尚未就绪', {
        ...summarizeTask(task),
        trigger,
      })
      scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
      return
    }
    if (!lifecycle.isCurrent(command)) return
    if (task.retryAt != null && task.retryAt > Date.now()) {
      scheduleDeliveryResumeAt(task.retryAt)
      logBatchDiagnostic('投递任务保持运行，等待下一轮取岗时间', {
        ...summarizeTask(task),
        trigger,
        retryAt: task.retryAt,
        waitMs: task.retryAt - Date.now(),
      })
      return
    }
    if (task.retryAt != null) {
      task.retryAt = undefined
      delete task.interruption
      // 一轮冷却结束后允许下一次真实列表刷新重新计数；否则上一轮的累计次数会把每次
      // 自动恢复都当成第四次失败，永远跳过刷新直接再次冷却。
      if (task.detailRecoveryAttempts != null) task.detailRecoveryAttempts = 0
      saveDeliveryTask(task, task.id)
    }
    // 用户主动结束或暂停时不得把停止标志清掉。暂停是异步的（要先落盘再调后台），
    // 在它完成之前持久状态仍是 running，这里若照常清标志，自动恢复就会把刚暂停的任务重新拉起来。
    if (
      stopReason !== 'manual-stop' &&
      stopReason !== 'manual-pause' &&
      (durableDeliveryTask.value?.status === 'running' ||
        durableDeliveryTask.value?.status === 'waiting-for-page')
    ) {
      common.deliverStop = false
    }
    if (common.deliverLock || common.deliverStop) {
      logBatchDiagnostic('恢复投递任务跳过：任务锁定或已停止', {
        ...summarizeTask(task),
        trigger,
        deliverLock: common.deliverLock,
        deliverStop: common.deliverStop,
      })
      return
    }
    const step = getCurrentTaskStep(task)
    if (step == null) {
      // 换轮瞬间 currentIndex 会短暂越过步骤边界。运行循环把这个状态解读为「该补池换轮」，
      // 恢复路径以前却判成任务级错误——于是恰好在换轮时刷新页面会杀掉一个健康的任务。
      // 只有 steps 本身为空才是真正的结构损坏（后台的 assertCheckpoint 也按此判定）。
      if (task.steps.length > 0) {
        const runToken = acquireDeliveryRun()
        if (runToken == null) return
        lifecycle.complete(command)
        try {
          logBatchDiagnostic('恢复投递任务：当前轮次已处理完，继续补充下一轮岗位', {
            ...summarizeTask(task),
            trigger,
          })
          await runDeliveryTask(task, runToken)
        } finally {
          releaseDeliveryRun(runToken)
        }
        return
      }
      logBatchDiagnostic('恢复投递任务失败：投递任务没有任何执行步骤', {
        ...summarizeTask(task),
        trigger,
      })
      await terminatePersistentDeliveryTask(task.id, 'terminal-error', '投递任务缺少执行步骤')
      clearDeliveryTask(task.id)
      return
    }
    const actualSource = inferDeliveryLimitSource()
    const resumeNavigation = getValidAutoResumeNavigation(step)
    const runtimeHeartbeat = getFreshDeliveryTaskHeartbeat(
      task,
      step.source,
      Date.now(),
      step.expectation?.id,
      step.searchDirection,
    )
    const onExpectedSearchLocation = step.source !== 'search' || isSearchStepLocation(step)
    const resumeFromHeartbeat =
      resumeNavigation == null &&
      runtimeHeartbeat != null &&
      actualSource === step.source &&
      onExpectedSearchLocation
    const resumeFromPersistentTask =
      durableDeliveryTask.value?.runId === task.id &&
      (task.legacyMigrationPending !== true || Boolean(task.activeBatch?.items.length)) &&
      (durableDeliveryTask.value.status === 'running' ||
        durableDeliveryTask.value.status === 'waiting-for-page')
    const resumeFromPendingRegistration = pendingBackgroundRegistrationTaskId.value === task.id
    if (
      resumeNavigation == null &&
      !resumeFromHeartbeat &&
      !resumeFromPersistentTask &&
      !resumeFromPendingRegistration
    ) {
      const heartbeatAgeMs =
        task.runtimeHeartbeat == null ? null : Date.now() - task.runtimeHeartbeat.at
      logBatchDiagnostic('恢复投递任务跳过：缺少主动恢复标记', {
        ...summarizeTask(task),
        trigger,
        actualSource,
        expectedSource: step.source,
        currentStepStatus: step.status,
        heartbeatAgeMs,
        heartbeatSource: task.runtimeHeartbeat?.source ?? null,
        heartbeatMaxAgeMs: DELIVERY_TASK_HEARTBEAT_MAX_AGE_MS,
        nextAction: '清理未登记到后台的历史任务，等待用户手动点击开始投递',
      })
      await flushRunState('恢复任务缺少主动恢复标记')
      clearDeliveryTask(task.id)
      return
    }
    if (resumeNavigation != null && !resumeFromPersistentTask && actualSource !== step.source) {
      if (resumeNavigation.onFromUrl) {
        logBatchDiagnostic('恢复投递任务等待目标来源跳转生效', {
          ...summarizeTask(task),
          trigger,
          expectedSource: step.source,
          actualSource,
          attemptedTargetUrl: resumeNavigation.attempt.targetUrl,
          attemptedFromUrl: resumeNavigation.attempt.fromUrl,
          attemptAgeMs: resumeNavigation.attemptAgeMs,
          waitTimeoutMs: resumeNavigationPendingTimeoutMs,
        })
        return
      }

      logBatchDiagnostic('恢复投递任务停止：目标来源跳转后仍不匹配', {
        ...summarizeTask(task),
        trigger,
        expectedSource: step.source,
        actualSource,
        attemptedTargetUrl: resumeNavigation.attempt.targetUrl,
        attemptedFromUrl: resumeNavigation.attempt.fromUrl,
        attemptAgeMs: resumeNavigation.attemptAgeMs,
        waitTimeoutMs: resumeNavigationPendingTimeoutMs,
      })
      await flushRunState('恢复任务跳转后仍不匹配')
      if (task.legacyMigrationPending) {
        await terminatePersistentDeliveryTask(task.id, 'terminal-error', '旧投递任务恢复位置无效')
      }
      clearDeliveryTask(task.id)
      return
    }
    if (resumeNavigation != null && !resumeFromPersistentTask && !resumeNavigation.onTargetUrl) {
      logBatchDiagnostic('恢复投递任务停止：主动恢复标记未到目标页', {
        ...summarizeTask(task),
        trigger,
        expectedSource: step.source,
        actualSource,
        attemptedTargetUrl: resumeNavigation.attempt.targetUrl,
        attemptedFromUrl: resumeNavigation.attempt.fromUrl,
        attemptAgeMs: resumeNavigation.attemptAgeMs,
        waitTimeoutMs: resumeNavigationPendingTimeoutMs,
      })
      await flushRunState('恢复任务未到目标页')
      if (task.legacyMigrationPending) {
        await terminatePersistentDeliveryTask(task.id, 'terminal-error', '旧投递任务恢复位置无效')
      }
      clearDeliveryTask(task.id)
      return
    }
    if (task.legacyMigrationPending) {
      task.legacyMigrationPending = false
      saveDeliveryTask(task, task.id)
    }
    const runToken = acquireDeliveryRun()
    if (runToken == null) {
      logBatchDiagnostic('恢复投递任务跳过：已有投递 owner', {
        ...summarizeTask(task),
        trigger,
      })
      return
    }
    lifecycle.complete(command)
    try {
      try {
        await assertDeliveryRuntimeHealthy(
          '自动恢复投递前',
          { ...summarizeTask(task), trigger },
          true,
        )
      } catch {
        requestDeliveryStop('runtime-reconnect')
        await releasePersistentDeliveryTask(task).catch(() => undefined)
        scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
        AgentMessage.info('插件后台正在重连，投递任务会自动继续')
        return
      }
      if (!canContinueDeliveryRun(runToken)) return
      jobList.setDeliveryPoolCaptureEnabled(true)
      step.resumeNavigationAttempt = undefined
      saveDeliveryTask(task, task.id)
      if (!hasDailyDeliveryRemaining(todayData)) {
        logBatchDiagnostic('恢复投递任务停止：今日额度已完成', {
          ...summarizeTask(task),
          trigger,
        })
        await terminatePersistentDeliveryTask(task.id, 'daily-limit', '今日投递额度已完成')
        clearDeliveryTask(task.id)
        return
      }
      if (task.poolWarmup?.completed === false) {
        logBatchDiagnostic('恢复投递任务继续首次补充投递池', {
          ...summarizeTask(task),
          trigger,
        })
        await runDeliveryTask(task, runToken)
        return
      }
      const onExpectedStepLocation =
        actualSource === step.source && (step.source !== 'search' || isSearchStepLocation(step))
      if (onExpectedStepLocation) {
        const expectationReady = await ensureGroupExpectationStep(step, runToken, '恢复投递任务')
        if (!expectationReady || !canContinueDeliveryRun(runToken)) {
          logBatchDiagnostic('恢复投递任务停止：求职期望岗位列表不可用', {
            ...summarizeTask(task),
            expectation: step.expectation ? getExpectationLabel(step.expectation) : null,
            trigger,
          })
          if (!canContinueDeliveryRun(runToken)) return
          await terminatePersistentDeliveryTask(task.id, 'terminal-error', '求职期望岗位列表不可用')
          clearDeliveryTask(task.id)
          return
        }
        const ready = await waitForJobListReady(step.source)
        if (!ready || !canContinueDeliveryRun(runToken)) {
          logBatchDiagnostic('恢复投递任务等待岗位列表超时或已停止', {
            ...summarizeTask(task),
            source: step.source,
            listLength: jobList._list.value.length,
            trigger,
          })
          return
        }
      }
      logBatchDiagnostic('恢复投递任务继续执行', {
        ...summarizeTask(task),
        trigger,
        resumeReason: resumeFromPersistentTask
          ? 'durable-background-task'
          : resumeFromHeartbeat
            ? 'fresh-runtime-heartbeat'
            : 'internal-navigation',
      })
      await runDeliveryTask(task, runToken)
    } finally {
      releaseDeliveryRun(runToken)
    }
  }

  function handoffDelivery(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    reason: DeliveryOwnershipLost | 'account-changed',
  ) {
    if (!canContinueDeliveryRun(runToken)) return
    workerHandoffMessage =
      reason === 'account-changed'
        ? '账号已切换，当前页面停止投递'
        : reason.result.conflict === 'worker-owned'
          ? '当前页面已失去投递执行权'
          : '后台任务状态已变更，当前页面停止投递'
    common.deliverStop = true
    lifecycle.interrupt()
    endBackgroundKeepAlive()
    const { task: current, conflict } =
      reason === 'account-changed' ? { task: null, conflict: reason } : reason.result
    logBatchDiagnostic('投递执行权已变更，当前页面停止处理', {
      taskId: task.id,
      conflict,
      status: current?.status,
      revision: current?.revision,
    })
    if (current?.status === 'running' || current?.status === 'waiting-for-page')
      scheduleDeliveryResumeAt(
        Math.max(Date.now() + deliveryReconnectRetryMs, current.leaseExpiresAt ?? 0),
      )
  }

  async function confirmBatchOwner(task: DeliveryTask, runToken: DeliveryRunToken) {
    if (!canContinueDeliveryRun(runToken)) return false
    let diagnostic: Record<string, unknown>
    try {
      if (getCurrentAccountUid() !== task.accountUid) {
        handoffDelivery(task, runToken, 'account-changed')
        return false
      }
      const current = await checkpointPersistentDeliveryTask(task)
      if (!canContinueDeliveryRun(runToken)) return false
      if (getCurrentAccountUid() !== task.accountUid) {
        handoffDelivery(task, runToken, 'account-changed')
        return false
      }
      if (
        current?.status === 'running' &&
        current.runId === task.id &&
        current.accountUid === task.accountUid &&
        current.leaseExpiresAt != null &&
        current.leaseExpiresAt > Date.now()
      )
        return true
      diagnostic = {
        status: current?.status,
        revision: current?.revision,
        leaseExpiresAt: current?.leaseExpiresAt,
      }
    } catch (error) {
      if (error instanceof DeliveryOwnershipLost) {
        handoffDelivery(task, runToken, error)
        return false
      }
      if (!canContinueDeliveryRun(runToken)) return false
      diagnostic = getRuntimeCommunicationDiagnostic(error)
    }
    requestDeliveryStop('runtime-reconnect')
    common.deliverStop = true
    logBatchDiagnostic('建联前未能确认执行权，保留岗位等待恢复', { taskId: task.id, ...diagnostic })
    return false
  }

  async function waitForTaskRest(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    rest: BatchRest,
    restored: boolean,
  ) {
    task.batchRest = rest
    setDeliveryPhase(runToken, 'waiting')
    if (!restored) await saveAndCheckpointDeliveryTask(task, '批量休息检查点写入失败')
    if (!canContinueDeliveryRun(runToken)) return
    const remainingMs = Math.max(0, rest.dueAt - Date.now())
    logBatchDiagnostic(restored ? '恢复批量休息' : '批量休息已保存', {
      taskId: task.id,
      ...rest,
      remainingMs,
    })
    if (remainingMs > 0) {
      reportDeliveryWait(`批次休息（已投 ${rest.successCount} 个）`, remainingMs)
      await waitForDeliveryDeadline(
        rest.dueAt,
        runToken.abort.signal,
        () => !canContinueDeliveryRun(runToken),
        task.id,
      )
    }
    if (!canContinueDeliveryRun(runToken)) return
    const wokeAt = Date.now()
    // A frozen page may no longer be the owner. Only let the coordinator
    // clear this deadline for the current worker before advancing the batch.
    delete task.batchRest
    setDeliveryPhase(runToken, restored ? 'acquiring' : 'processing')
    if (!(await confirmBatchOwner(task, runToken))) return
    saveDeliveryTask(task, task.id)
    clearDeliveryActivity()
    logBatchDiagnostic('批量休息到期继续', {
      taskId: task.id,
      ...rest,
      restored,
      wokeAt,
      lateMs: Math.max(0, wokeAt - rest.dueAt),
    })
  }

  async function runDeliveryBatch(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    batchItems?: Parameters<typeof deliver.jobListHandle>[0],
    batchTarget = '当前页',
  ) {
    if (!canContinueDeliveryRun(runToken)) return 'stopped'
    try {
      assertBossSecurityCheckClear()
    } catch (error) {
      if (error instanceof SecurityCheckRequiredError) {
        deliver.terminalError = error.message
        return 'securityCheck'
      }
      throw error
    }
    setDeliveryPhase(runToken, 'processing')
    await assertDeliveryRuntimeHealthy(`${batchTarget}处理前`, summarizeTask(task))
    if (!canContinueDeliveryRun(runToken)) return 'stopped'
    const result = await deliver.jobListHandle(batchItems, getExecutionFormData(), {
      taskId: task.id,
      confirmOwner: () => confirmBatchOwner(task, runToken),
      onBatchRest: (rest) => waitForTaskRest(task, runToken, rest, false),
      onIdle: () => {
        planSupplyRefill(task, runToken)
      },
      shouldRefill: () => planSupplyRefill(task, runToken),
    })
    if (
      result === 'completed' &&
      ((task.detailRecoveryAttempts ?? 0) > 0 || (task.aiUnavailableAttempts ?? 0) > 0)
    ) {
      task.detailRecoveryAttempts = 0
      delete task.aiUnavailableAttempts
      delete task.interruption
      saveDeliveryTask(task, task.id)
    }
    return result
  }

  async function runDeliveryTask(task: DeliveryTask, runToken: DeliveryRunToken) {
    if (!canContinueDeliveryRun(runToken)) return
    const heartbeatTimer = await startDeliveryTaskHeartbeat(task, runToken)
    if (heartbeatTimer == null) {
      if (stopReason === 'manual-stop' || stopReason === 'manual-pause') return
      if (terminalFailureMessage != null) {
        await terminatePersistentDeliveryTask(
          task.id,
          'terminal-error',
          terminalFailureMessage,
        ).catch(() => undefined)
        clearDeliveryTask(task.id)
      } else if (workerHandoffMessage == null) {
        await releasePersistentDeliveryTask(task).catch(() => undefined)
      }
      if (stopReason === 'runtime-reconnect') {
        scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
      }
      return
    }
    const runStartedAt = Date.now()
    const runStartedStatistics = {
      success: todayData.success,
      total: todayData.total,
      jobContent: todayData.jobContent,
      aiFiltering: todayData.aiFiltering,
      companySizeRange: todayData.companySizeRange,
      activityFilter: todayData.activityFilter,
      goldHunterFilter: todayData.goldHunterFilter,
      repeat: todayData.repeat,
      amap: todayData.amap,
    }
    deliver.resetBatchPace()
    let stepMsg = '投递结束'
    try {
      logger.debug('start combined delivery task', { task, page })
      logBatchDiagnostic('投递任务启动', summarizeTask(task))
      const rest = readBatchRest(task)
      if (rest) await waitForTaskRest(task, runToken, rest, true)
      while (canContinueDeliveryRun(runToken)) {
        setDeliveryPhase(runToken, 'acquiring')
        if (!hasDailyDeliveryRemaining(todayData)) {
          requestDeliveryStop('daily-limit')
          stepMsg = `今日投递已达到 ${DAILY_DELIVERY_LIMIT}`
          logBatchDiagnostic('投递任务停止：今日额度已完成', summarizeTask(task))
          await flushRunState('今日额度完成')
          break
        }
        let step = getCurrentTaskStep(task)
        if (step == null) {
          stepMsg = '当前投递池已处理完，正在补充下一轮岗位'
          logBatchDiagnostic('当前投递池已处理完，准备补充下一轮岗位', summarizeTask(task))
          const restartOutcome = await restartAcquisitionCycle(task, runToken)
          if (restartOutcome === 'continue') continue
          // 'waiting' 表示换轮已安排重试，任务应保持运行；只有 'stopped' 才是失败，
          // 且失败原因由 restartAcquisitionCycle 内部给出，这里只做兜底。
          if (
            restartOutcome === 'stopped' &&
            terminalFailureMessage == null &&
            canContinueDeliveryRun(runToken)
          ) {
            markTerminalFailure('无法创建下一轮取岗任务')
          }
          break
        }
        const mixedQueueResult = await runMixedQueueBatchIfReady(task, runToken)
        if (!canContinueDeliveryRun(runToken)) {
          stepMsg = stopReason === 'runtime-reconnect' ? '等待页面重新连接' : '投递已停止'
          break
        }
        if (mixedQueueResult === 'finished') break
        if (mixedQueueResult === 'continue') continue
        const runnableStepIndex = findNextRunnableTaskStepIndex(task)
        if (runnableStepIndex < 0) {
          if (await waitForDeferredAcquisitionSteps(task, '所有取岗步骤仍在重试窗口内')) {
            stepMsg = '来源暂时不可用，等待自动重试'
            break
          }
        } else if (runnableStepIndex !== task.currentIndex) {
          task.currentIndex = runnableStepIndex
          step = task.steps[runnableStepIndex]
          saveDeliveryTask(task, task.id)
          logBatchDiagnostic('当前取岗步骤尚未到重试时间，改用其他可运行步骤', {
            ...summarizeTask(task),
            nextStep: getTaskStepLabel(step),
          })
        }
        const actualSource = inferDeliveryLimitSource()
        const searchLocationMismatch = step.source === 'search' && !isSearchStepLocation(step)
        const searchPoolReadyOnCurrentPage =
          step.source === 'search' &&
          actualSource === 'search' &&
          searchLocationMismatch &&
          getCurrentSearchPoolSize() > 0
        if (searchPoolReadyOnCurrentPage) {
          step.resumeNavigationAttempt = undefined
          step.poolSizeAtEntry = Math.max(step.poolSizeAtEntry ?? 0, getCurrentSearchPoolSize())
          saveDeliveryTask(task, task.id)
          logBatchDiagnostic('搜索来源沿用当前投递池继续执行', {
            ...summarizeTask(task),
            actualSource,
            currentUrl: location.href,
            targetUrl: step.url,
            poolSize: getCurrentSearchPoolSize(),
          })
        } else if (actualSource !== step.source || searchLocationMismatch) {
          const previousListSignature = getCurrentJobListSignature()
          prepareStepNavigation(task, step)
          stepMsg = `切换到${sourceLabelMap[step.source]}继续投递`
          logBatchDiagnostic('投递任务切换来源', {
            ...summarizeTask(task),
            actualSource,
            targetSource: step.source,
            targetUrl: step.url,
          })
          await flushRunState()
          if (!canContinueDeliveryRun(runToken)) {
            stepMsg = stopReason === 'runtime-reconnect' ? '等待页面重新连接' : '投递已停止'
            break
          }
          jobList.setDeliveryPoolCaptureEnabled(false)
          const navigated = await navigateToStep(step.url, '投递任务切换来源', runToken)
          if (!navigated) {
            jobList.setDeliveryPoolCaptureEnabled(true)
            stepMsg = `${getTaskStepLabel(step)}本轮切换失败，已跳过`
            markAcquisitionStepUnavailable(task, step, '投递任务切换来源失败')
            if (await finishCurrentStep(task, runToken)) break
            continue
          }
          const ready =
            step.source === 'search'
              ? await waitForSearchStepReadyAfterNavigation(
                  step,
                  previousListSignature,
                  '投递任务切换来源',
                )
              : await waitForSourceReadyAfterNavigation(
                  step.source,
                  '投递任务切换来源',
                  previousListSignature,
                )
          jobList.setDeliveryPoolCaptureEnabled(true)
          if (!canContinueDeliveryRun(runToken)) {
            stepMsg = stopReason === 'runtime-reconnect' ? '等待页面重新连接' : '投递已停止'
            break
          }
          if (!ready) {
            stepMsg = `${getTaskStepLabel(step)}本轮加载失败，已跳过`
            markAcquisitionStepUnavailable(task, step, '投递任务切换后岗位列表未就绪')
            if (await finishCurrentStep(task, runToken)) break
            continue
          }
          step.resumeNavigationAttempt = undefined
          saveDeliveryTask(task, task.id)
          touchDeliveryTaskHeartbeat(task)
          continue
        }
        setDeliveryLimitSourceOverride(step.source)
        step.status = 'running'
        saveDeliveryTask(task, task.id)
        const expectationReady = await ensureGroupExpectationStep(step, runToken, '执行投递步骤')
        if (!canContinueDeliveryRun(runToken)) {
          stepMsg = stopReason === 'runtime-reconnect' ? '等待页面重新连接' : '投递已停止'
          break
        }
        if (!expectationReady) {
          stepMsg = `${getTaskStepLabel(step)}无法读取岗位列表`
          if (await finishCurrentStep(task, runToken)) break
          continue
        }
        if (
          getDeliverableJobs(getConfiguredSourcePool(step.source)).length === 0 &&
          getDeliverableJobs(jobList._list.value).length === 0
        ) {
          stepMsg = `${sourceLabelMap[step.source]}当前可投递岗位已耗尽`
          logBatchDiagnostic('当前来源可投递岗位已耗尽', {
            ...summarizeTask(task),
            source: step.source,
            poolSize: getDeliverableJobs(getConfiguredSourcePool(step.source)).length,
            listLength: jobList._list.value.length,
          })
          if (await finishCurrentStep(task, runToken)) break
          continue
        }
        if (!hasSourceRemaining(step.source)) {
          stepMsg = `${sourceLabelMap[step.source]}未启用或今日额度已完成`
          logBatchDiagnostic('当前来源不可继续', {
            ...summarizeTask(task),
            source: step.source,
            sourceSuccess: getDeliveryLimitSuccess(todayData, step.source),
            sourceWeight: getConfiguredSourceWeight(step.source),
          })
          if (await finishCurrentStep(task, runToken)) break
          continue
        }
        if (step.pagesDone > 0) {
          const targetPage = step.pagesDone + 1
          const pageReady = await jumpToTaskPage(targetPage, runToken)
          if (!pageReady) {
            stepMsg = `${sourceLabelMap[step.source]}无法继续第 ${targetPage} 页`
            logBatchDiagnostic('投递任务停止：无法跳转到目标页', {
              ...summarizeTask(task),
              source: step.source,
              targetPage,
              page: Number(page.value.page) || null,
              listLength: jobList._list.value.length,
            })
            if (await finishCurrentStep(task, runToken)) break
            continue
          }
        }
        await waitForDeliveryDelay(builtInDeliveryStartDelay)
        if (!canContinueDeliveryRun(runToken)) {
          stepMsg = stopReason === 'runtime-reconnect' ? '等待页面重新连接' : '投递已停止'
          break
        }
        if (jobList._list.value.length === 0) {
          stepMsg = `${sourceLabelMap[step.source]}岗位列表为空`
          logBatchDiagnostic('投递任务停止：岗位列表为空', {
            ...summarizeTask(task),
            source: step.source,
            page: Number(page.value.page) || null,
          })
          if (await finishCurrentStep(task, runToken)) break
          continue
        }
        const currentFirstJobId = jobList._list.value[0]?.encryptJobId ?? ''
        if (
          (location.href.includes('/web/geek/job-recommend') ||
            location.href.includes('/web/geek/jobs')) &&
          step.lastPage?.len === jobList._list.value.length &&
          step.lastPage.firstJobId === currentFirstJobId
        ) {
          stepMsg = `${sourceLabelMap[step.source]}未能获取更多岗位(job列表无变化)`
          logBatchDiagnostic('投递任务停止：岗位列表无变化', {
            ...summarizeTask(task),
            source: step.source,
            page: Number(page.value.page) || null,
            listLength: jobList._list.value.length,
            firstJobId: currentFirstJobId,
            lastPage: step.lastPage,
          })
          if (await finishCurrentStep(task, runToken)) break
          continue
        }
        logBatchDiagnostic('开始处理当前页岗位', {
          ...summarizeTask(task),
          source: step.source,
          page: Number(page.value.page) || null,
          pagesDone: step.pagesDone,
          listLength: jobList._list.value.length,
          firstJobId: currentFirstJobId,
        })
        const result = await runDeliveryBatch(task, runToken)
        logBatchDiagnostic(result === 'completed' ? '当前页处理完成' : '当前页处理返回', {
          ...summarizeTask(task),
          source: step.source,
          result,
          page: Number(page.value.page) || null,
          listLength: jobList._list.value.length,
          firstJobId: jobList._list.value[0]?.encryptJobId ?? '',
        })
        if (result === 'rateLimited') {
          stepMsg = await backOffForRateLimit(task)
          break
        }
        if (result === 'aiUnavailable') {
          stepMsg = await pauseForUnavailableAi(task, 'AI 请求失败，投递已暂停')
          break
        }
        if (result === 'sessionUnavailable') {
          stepMsg = pauseForUnavailableSession('页面会话已失效，投递已暂停')
          break
        }
        if (result === 'securityCheck') {
          stepMsg = pauseForSecurityCheck()
          break
        }
        if (result === 'sourceDeferred') {
          stepMsg = await deferForSourceRetry(task, '本地动作队列暂时拥塞，稍后自动继续')
          break
        }
        if (result === 'detailRefused') {
          stepMsg = deliver.terminalError || '详情接口连续被拒'
          if (!(await recoverFromDetailRefusal(task, runToken, stepMsg))) break
          continue
        }
        if (result === 'terminalError') {
          stepMsg = deliver.terminalError || '岗位处理发生运行错误'
          markTerminalFailure(stepMsg)
          break
        }
        if (result === 'sourceLimit') requestDeliveryStop('daily-limit')
        if (result === 'completed' || result === 'sourceLimit') {
          step.lastPage = {
            len: jobList._list.value.length,
            firstJobId: jobList._list.value[0]?.encryptJobId ?? '',
          }
          saveDeliveryTask(task, task.id)
        }
        if (common.deliverStop) {
          await flushRunState(stopReason === 'manual-stop' ? '用户手动停止' : '执行端中断')
          stepMsg = stopReason === 'manual-stop' ? '投递已停止' : '等待页面重新连接'
          logBatchDiagnostic('处理当前页后检测到任务停止标记', {
            ...summarizeTask(task),
            manualStop: stopReason === 'manual-stop',
            waitingForReconnect: stopReason === 'runtime-reconnect',
          })
          break
        }
        if (result === 'sourceLimit') {
          requestDeliveryStop('daily-limit')
          stepMsg = '今日额度已完成'
          logBatchDiagnostic('投递任务切换：当前页触发每日额度完成', {
            ...summarizeTask(task),
            source: step.source,
          })
          if (await finishCurrentStep(task, runToken)) break
          continue
        }
        stepMsg = `${sourceLabelMap[step.source]}当前页处理完成`
        if (await rotateToNextPool(task, runToken)) break
      }
    } catch (e) {
      if (stopReason === 'manual-stop' || stopReason === 'manual-pause') {
        stepMsg = stopReason === 'manual-stop' ? '投递已停止' : '投递已暂停'
        return
      }
      if (e instanceof DeliveryOwnershipLost) {
        handoffDelivery(task, runToken, e)
        return
      }
      const providerHeartbeat = isProviderHeartbeatError(e)
      const runtimeHealthFailure = e instanceof ExtensionRuntimeHealthError
      const runtimeCommunicationFailure = providerHeartbeat || runtimeHealthFailure
      logger.error(runtimeCommunicationFailure ? '插件运行时通信异常，等待重连' : '获取失败', e)
      stepMsg = runtimeCommunicationFailure ? getRuntimeCommunicationMessage(e) : `获取失败! - ${e}`
      logBatchDiagnostic(
        runtimeCommunicationFailure
          ? '投递任务运行时通信异常：保留任务等待重连'
          : '投递任务异常退出',
        {
          ...summarizeTask(task),
          error: runtimeCommunicationFailure
            ? getRuntimeCommunicationDiagnostic(e)
            : getProviderHeartbeatDiagnostic(e),
        },
      )
      if (runtimeCommunicationFailure) requestDeliveryStop('runtime-reconnect')
      if (!runtimeCommunicationFailure) {
        markTerminalFailure(e instanceof Error ? e.message : String(e))
      }
      await flushRunState(runtimeCommunicationFailure ? '运行时通信异常等待重连' : '异常退出')
    } finally {
      window.clearInterval(heartbeatTimer)
      try {
        if (workerHandoffMessage != null) {
          // Only the new owner may save or release the task.
          endBackgroundKeepAlive()
        } else if (stopReason === 'manual-stop' || stopReason === 'manual-pause') {
          // The ordered manual command owns the lifecycle write after this run drains.
          if (stopReason === 'manual-pause') await checkpointPersistentDeliveryTask(task)
        } else if (keepsDeliveryCheckpoint(stopReason)) {
          // 检查点必须留着：模型修好后点「继续」要能接着原来的位置跑，
          // 而 terminate 会连同检查点一起清掉，等于让用户从头再来。
          await pausePersistentDeliveryTask(task.id)
        } else if (stopReason === 'rate-limited') {
          activePhase = 'waiting'
          await releasePersistentDeliveryTask(task)
        } else if (stopReason === 'daily-limit' || !hasDailyDeliveryRemaining(todayData)) {
          await terminatePersistentDeliveryTask(task.id, 'daily-limit', '今日投递额度已完成')
          clearDeliveryTask(task.id)
        } else if (terminalFailureMessage != null) {
          await terminatePersistentDeliveryTask(task.id, 'terminal-error', terminalFailureMessage)
          clearDeliveryTask(task.id)
        } else {
          activePhase = 'waiting'
          await releasePersistentDeliveryTask(task)
        }
      } catch (error) {
        logger.warn('保存后台投递任务退出状态失败', { error })
      }
      const shouldScheduleResume = shouldAutoResumeDelivery({
        reason: stopReason,
        terminalFailureMessage,
        workerOwnershipBlocked: workerHandoffMessage != null,
        hasDailyDeliveryRemaining: hasDailyDeliveryRemaining(todayData),
      })
      if (shouldScheduleResume) {
        scheduleDeliveryResumeAt(
          task.retryAt != null && task.retryAt > Date.now()
            ? task.retryAt
            : Date.now() + deliveryReconnectRetryMs,
        )
      }
      if (ownsDeliveryRun(runToken)) {
        try {
          setDeliveryLimitSourceOverride(null)
          logger.debug('日志信息', log.data)
          // stopReason 已经是权威。剩下两种退出态不是「停止」：没拿到执行权（未开始），
          // 以及正常让出等待下一次恢复。额度耗尽即使没走到设置处也按 daily-limit 汇报。
          const exitReason: DeliveryStopReason | 'worker-handoff' | 'waiting-for-page' =
            stopReason ??
            (!hasDailyDeliveryRemaining(todayData)
              ? 'daily-limit'
              : workerHandoffMessage != null
                ? 'worker-handoff'
                : 'waiting-for-page')
          const exitMessage =
            exitReason === 'manual-stop'
              ? '投递已停止'
              : exitReason === 'manual-pause'
                ? '投递已暂停'
                : (workerHandoffMessage ?? stepMsg)
          const hardFiltered =
            todayData.jobContent -
            runStartedStatistics.jobContent +
            (todayData.companySizeRange - runStartedStatistics.companySizeRange) +
            (todayData.activityFilter - runStartedStatistics.activityFilter) +
            (todayData.goldHunterFilter - runStartedStatistics.goldHunterFilter) +
            (todayData.amap - runStartedStatistics.amap)
          const cycleSummary = {
            durationMs: Date.now() - runStartedAt,
            processed: todayData.total - runStartedStatistics.total,
            delivered: todayData.success - runStartedStatistics.success,
            hardFiltered,
            aiFiltered: todayData.aiFiltering - runStartedStatistics.aiFiltering,
            duplicate: todayData.repeat - runStartedStatistics.repeat,
            remainingPools: summarizePools({
              group: getDeliverableJobs(getConfiguredSourcePool('group')),
              search: getDeliverableJobs(getConfiguredSourcePool('search')),
            }),
            pendingActiveBatch: getPendingActiveDeliveryBatchItems(task).length,
            stopReason: exitReason,
            terminalMessage: terminalFailureMessage,
            waitingForReconnect: exitReason === 'runtime-reconnect',
          }
          logBatchDiagnostic('投递运行周期摘要', {
            ...summarizeTask(task),
            ...cycleSummary,
          })
          logBatchDiagnostic('投递任务退出', {
            ...summarizeTask(task),
            message: exitMessage,
            deliverStop: common.deliverStop,
            deliverLock: common.deliverLock,
            stopReason: exitReason,
            terminalMessage: terminalFailureMessage,
            waitingForReconnect: exitReason === 'runtime-reconnect',
            willResume: shouldScheduleResume,
          })
          AgentMessage.info(exitMessage)
          await flushRunState('投递任务退出')
        } finally {
          releaseDeliveryRun(runToken)
        }
      }
    }
  }

  async function startDeliveryTaskHeartbeat(task: DeliveryTask, runToken: DeliveryRunToken) {
    if (!touchDeliveryTaskHeartbeat(task)) {
      common.deliverStop = true
      logBatchDiagnostic('投递任务停止：运行心跳写入失败', summarizeTask(task))
      return null
    }
    try {
      const claimed = await claimPersistentDeliveryTask(task)
      if (!canContinueDeliveryRun(runToken)) return null
      if (!claimed) {
        return null
      }
      try {
        await checkpointPersistentDeliveryTask(task)
      } catch (error) {
        if (isProviderHeartbeatError(error)) {
          logBatchDiagnostic('投递任务检查点暂时不可用，将继续重试', {
            ...summarizeTask(task),
            ...getProviderHeartbeatDiagnostic(error),
          })
        } else {
          throw error
        }
      }
    } catch (error) {
      if (!canContinueDeliveryRun(runToken)) return null
      const reconnectRequested =
        error instanceof ExtensionRuntimeHealthError ||
        isProviderHeartbeatError(error) ||
        isExtensionContextInvalidatedError(error)
      if (error instanceof DeliveryOwnershipLost) {
        handoffDelivery(task, runToken, error)
        return null
      }
      if (reconnectRequested) requestDeliveryStop('runtime-reconnect')
      logBatchDiagnostic(
        reconnectRequested ? '投递任务等待：后台连接暂时中断' : '投递任务停止：后台运行态登记失败',
        {
          ...summarizeTask(task),
          error: error instanceof Error ? error.message : String(error),
        },
      )
      if (!reconnectRequested) {
        markTerminalFailure(error instanceof Error ? error.message : '后台运行态登记失败')
      } else {
        scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
      }
      return null
    }

    if (!canContinueDeliveryRun(runToken)) return null
    let timer: number
    let checkpointInFlight = false
    let transientCheckpointFailure = false
    timer = window.setInterval(() => {
      if (!canContinueDeliveryRun(runToken)) {
        window.clearInterval(timer)
        return
      }
      if (!touchDeliveryTaskHeartbeat(task)) {
        window.clearInterval(timer)
        common.deliverStop = true
        markTerminalFailure('当前页面已失去投递任务所有权')
        logBatchDiagnostic('投递任务停止：运行心跳已失去任务所有权', summarizeTask(task))
        return
      }
      if (checkpointInFlight) return

      checkpointInFlight = true
      void checkpointPersistentDeliveryTask(task)
        .then(() => {
          if (!canContinueDeliveryRun(runToken)) return
          if (transientCheckpointFailure) {
            transientCheckpointFailure = false
            logBatchDiagnostic('投递任务检查点连接已恢复', summarizeTask(task))
          }
        })
        .catch((error) => {
          // A heartbeat started before pause/release can be rejected after the
          // run has stopped. That belongs to the old lifecycle, not a new failure.
          if (!canContinueDeliveryRun(runToken)) return
          if (error instanceof DeliveryOwnershipLost) {
            window.clearInterval(timer)
            handoffDelivery(task, runToken, error)
            return
          }
          if (isProviderHeartbeatError(error)) {
            if (!transientCheckpointFailure) {
              transientCheckpointFailure = true
              logBatchDiagnostic('投递任务检查点暂时不可用，将继续重试', {
                ...summarizeTask(task),
                ...getProviderHeartbeatDiagnostic(error),
              })
            }
            return
          }

          window.clearInterval(timer)
          if (
            error instanceof ExtensionRuntimeHealthError ||
            isProviderHeartbeatError(error) ||
            isExtensionContextInvalidatedError(error)
          ) {
            requestDeliveryStop('runtime-reconnect')
            scheduleDeliveryResumeAt(Date.now() + deliveryReconnectRetryMs)
          } else {
            common.deliverStop = true
            markTerminalFailure(error instanceof Error ? error.message : '后台任务检查点写入失败')
          }
          logBatchDiagnostic(
            stopReason === 'runtime-reconnect'
              ? '投递任务等待：后台连接中断，保留任务并自动重连'
              : '投递任务停止：后台任务检查点写入失败',
            {
              ...summarizeTask(task),
              error: error instanceof Error ? error.message : String(error),
            },
          )
        })
        .finally(() => {
          checkpointInFlight = false
        })
    }, DELIVERY_TASK_HEARTBEAT_INTERVAL_MS)
    return timer
  }

  async function ensureEnabledAiTasksReady() {
    const uid = user.getUserId()
    if (uid == null || String(uid).trim() === '') {
      logBatchDiagnostic('开始投递被拦截：未识别当前账号')
      AgentMessage.error('未识别当前 BOSS 账号')
      return null
    }
    try {
      const runtime = await counter.configRuntime(String(uid))
      if (
        getGreetingMode(conf.formData) === 'custom' &&
        !conf.formData.customGreeting.value.trim()
      ) {
        logBatchDiagnostic('开始投递被拦截：自定义招呼语为空')
        AgentMessage.error('请先填写自定义招呼语')
        return null
      }
      if (conf.formData.aiFiltering.enable && !runtime.readiness.aiFilteringReady) {
        logBatchDiagnostic('开始投递被拦截：AI 匹配未就绪', { readiness: runtime.readiness })
        AgentMessage.error('AI 匹配未就绪，请先配置模型并解析简历')
        return null
      }
      if (conf.formData.aiGreeting.enable && !runtime.readiness.aiGreetingReady) {
        logBatchDiagnostic('开始投递被拦截：AI 招呼语未就绪', { readiness: runtime.readiness })
        AgentMessage.error('AI 招呼语未就绪，请先填写姓名、配置模型并解析简历')
        return null
      }
      return runtime
    } catch (error) {
      logBatchDiagnostic('开始投递被拦截：AI 配置状态读取失败', {
        error: error instanceof Error ? error.message : String(error),
      })
      logger.warn('读取 AI 运行就绪状态失败', { error })
      AgentMessage.error('无法读取 AI 配置状态，请重新加载扩展后再试')
      return null
    }
  }

  async function runMixedQueueBatchIfReady(task: DeliveryTask, runToken: DeliveryRunToken) {
    const weights = {
      group: getConfiguredSourceWeight('group'),
      search: getConfiguredSourceWeight('search'),
    }
    const enabledSources = (['group', 'search'] as const).filter((source) => weights[source] > 0)
    if (enabledSources.length === 0) return 'fallback'
    deferStaleCredentialJobs()

    // 少于连续故障阈值的详情拒绝会让当前批次返回 completed；此时 activeBatch 已清掉，
    // 但岗位仍被 credentialRefreshRequired 排除在可投池之外。不能让这种岗位成为孤儿，
    // 没有活动批次时也要按它自己的来源分页刷新一次。
    if (task.activeBatch == null && findFirstCredentialBlockedJob(task) != null) {
      const recovered = await recoverFromDetailRefusal(task, runToken, '投递池发现岗位等待刷新凭据')
      if (!recovered) {
        await flushRunState('投递池详情恢复等待')
        return 'finished'
      }
    }

    const refillDue = planSupplyRefill(task, runToken)
    // 让出批次时保留原检查点；补给完成后先恢复它，不会重跑已完成岗位。
    if (!refillDue) {
      const resumedBatchResult = await resumeActiveDeliveryBatch(task, runToken)
      if (resumedBatchResult != null) return resumedBatchResult
    }

    let completedWarmupThisPass = false
    if (task.poolWarmup?.completed === false) {
      const warmedUp = await warmupDeliveryPool(task, runToken, weights, enabledSources)
      if (!warmedUp || !canContinueDeliveryRun(runToken)) return 'finished'
      completedWarmupThisPass = true
    }

    const pools = {
      group: getDeliverableJobs(getConfiguredSourcePool('group')),
      search: getDeliverableJobs(getConfiguredSourcePool('search')),
    }
    const uniquePools = dedupeDeliverySourcePools(pools, getDeliveryJobKey, getDeliveryJobSource)
    if (finalizeDrainedPrefetchSteps(task, uniquePools)) {
      saveDeliveryTask(task, task.id)
      return 'continue'
    }
    const currentSource = inferDeliveryLimitSource()
    const targetPoolPlan = buildDeliveryBatchPlan({
      batchSize: getSupplyPolicy(task).targetSize,
      weights,
    })
    const plan = buildDeliveryBatchPlan({
      batchSize: deliveryQueueBatchSize,
      weights,
    })
    const readyBatch = selectDeliveryBatch({
      batchSize: deliveryQueueBatchSize,
      getItemKey: getDeliveryJobKey,
      getItemOrder: getDeliveryJobOrder,
      getItemFreshness: (item) => item.fetchedAt,
      getItemSource: getDeliveryJobSource,
      pools: uniquePools,
      weights,
    })
    // 「下一步做什么」是纯判断，交给 decideAcquisition；这里只负责执行它的结论。
    const decision = decideAcquisition({
      enabledSources,
      poolSizes: {
        group: uniquePools.group.length,
        search: uniquePools.search.length,
      },
      targetPoolPlan,
      prefetchableSources: enabledSources.filter((source) => hasPrefetchableStep(task, source)),
      currentSource,
      lowWaterMark: getSupplyPolicy(task).lowWaterMark,
      warmupJustCompleted: completedWarmupThisPass,
      readyBatchSize: readyBatch.items.length,
      refillDue,
      weights,
      processedBySource: processedTodayBySource(),
    })

    if (decision.kind === 'switch-source') {
      logBatchDiagnostic('混合投递池切换来源补充', {
        ...summarizeTask(task),
        trigger: decision.trigger,
        targetSource: decision.source,
        candidates: decision.candidates,
        pools: summarizePools(uniquePools),
        targetPoolPlan,
      })
      const switchResult = await switchToSourceForPrefetch(task, runToken, decision.source, {
        missingSources: decision.candidates,
        plan,
        pools: uniquePools,
      })
      supplyRefillSchedule.clear(task.id)
      return switchResult === 'switched' || switchResult === 'skipped' ? 'continue' : 'finished'
    }

    if (decision.kind === 'prefetch-current') {
      const prefetchResult =
        decision.trigger === 'low-water'
          ? await prefetchCurrentSourceIfLowWater(task, runToken, currentSource, plan)
          : await prefetchUnderfilledCurrentSource(task, runToken, currentSource)
      supplyRefillSchedule.clear(task.id)
      if (!canContinueDeliveryRun(runToken)) return 'finished'
      if (prefetchResult === 'finished') return 'finished'
      if (prefetchResult === 'grew') return 'continue'

      if (prefetchResult === 'deferred') {
        // The page URL is not the task source of truth. A low-water refill can
        // deliberately target another source while the current step still
        // points at the previous search direction. Defer the step that owns the
        // failed source, otherwise the same page is retried on every loop and
        // the active task never reaches its controlled waiting state.
        const deferredStep = getPrefetchTaskStep(task, currentSource)
        if (deferredStep?.source === currentSource) {
          deferAcquisitionStepForRetry(
            task,
            deferredStep,
            '本轮没有确认来源耗尽，保留分页游标并稍后重试',
          )
        }
        return 'continue'
      }

      // 当前来源抓不动了：标记该步骤耗尽，若同来源还有后续步骤就切过去，
      // 否则回到常规路径消费现有投递池。
      const unavailableStep = getPrefetchTaskStep(task, currentSource)
      if (unavailableStep?.source === currentSource) {
        unavailableStep.prefetchExhausted = true
        unavailableStep.status = 'done'
        saveDeliveryTask(task, task.id)
      }
      const nextStepIndex = findNextTaskStepIndexBySource(task, currentSource)
      if (nextStepIndex >= 0) {
        const switchResult = await switchToSourceForPrefetch(
          task,
          runToken,
          currentSource,
          { missingSources: [currentSource], plan, pools: uniquePools },
          { targetStepIndex: nextStepIndex },
        )
        return switchResult === 'switched' || switchResult === 'skipped' ? 'continue' : 'finished'
      }
      const alternative = enabledSources.find(
        (source) => source !== currentSource && hasPrefetchableStep(task, source),
      )
      if (alternative) {
        const switchResult = await switchToSourceForPrefetch(task, runToken, alternative, {
          missingSources: [alternative],
          plan,
          pools: uniquePools,
        })
        return switchResult === 'switched' || switchResult === 'skipped' ? 'continue' : 'finished'
      }
      if (readyBatch.items.length === 0) {
        logBatchDiagnostic('混合投递池等待补充', {
          ...summarizeTask(task),
          pools: summarizePools(uniquePools),
          targetPoolPlan,
          nextAction: '当前来源已无更多可抓岗位，继续处理现有投递池',
        })
        return 'fallback'
      }
    }

    if (decision.kind === 'idle' && readyBatch.items.length === 0) {
      logBatchDiagnostic('混合投递池暂无可执行动作', {
        ...summarizeTask(task),
        reason: decision.reason,
        pools: summarizePools(uniquePools),
      })
      return 'fallback'
    }

    if (task.activeBatch != null) {
      const resumedBatchResult = await resumeActiveDeliveryBatch(task, runToken)
      if (resumedBatchResult != null) return resumedBatchResult
    }

    const batch = readyBatch
    if (batch.items.length === 0) return 'fallback'

    logBatchDiagnostic('投递池 FIFO 批次启动', {
      ...summarizeTask(task),
      batchSize: deliveryQueueBatchSize,
      sources: batch.plan,
      pools: summarizePools(uniquePools),
      items: batch.items.map(({ source, item }) => ({
        source,
        encryptJobId: item.encryptJobId,
        jobName: item.jobName,
      })),
    })
    task.activeBatch = {
      id: `${task.id}:${Date.now()}`,
      startedAt: Date.now(),
      items: batch.items.map(({ source, item }) => ({
        source,
        encryptJobId: item.encryptJobId,
      })),
    }
    await saveAndCheckpointDeliveryTask(task, 'FIFO 批次检查点写入失败')
    const result = await runDeliveryBatch(task, runToken, batch.items, '当前批次')
    logBatchDiagnostic(result === 'completed' ? '投递池 FIFO 批次完成' : '投递池 FIFO 批次返回', {
      ...summarizeTask(task),
      result,
      remainingPools: summarizePools({
        group: getDeliverableJobs(getConfiguredSourcePool('group')),
        search: getDeliverableJobs(getConfiguredSourcePool('search')),
      }),
    })
    if (result === 'completed' || result === 'sourceLimit') {
      delete task.activeBatch
      await saveAndCheckpointDeliveryTask(task, 'FIFO 批次完成检查点写入失败')
    }
    if (result === 'sourceLimit') {
      requestDeliveryStop('daily-limit')
      await flushRunState('混合投递池触发每日额度完成')
      return 'finished'
    }
    if (result === 'rateLimited') {
      await backOffForRateLimit(task)
      await flushRunState('混合投递池触发频率限制')
      return 'finished'
    }
    if (result === 'aiUnavailable') {
      await pauseForUnavailableAi(task, 'AI 请求失败，投递已暂停')
      await flushRunState('混合投递池等待可用模型')
      return 'finished'
    }
    if (result === 'sessionUnavailable') {
      pauseForUnavailableSession('页面会话已失效，投递已暂停')
      await flushRunState('混合投递池等待页面刷新')
      return 'finished'
    }
    if (result === 'securityCheck') {
      pauseForSecurityCheck()
      await flushRunState('混合投递池等待安全校验')
      return 'finished'
    }
    if (result === 'sourceDeferred') {
      await deferForSourceRetry(task, '本地动作队列暂时拥塞，稍后自动继续')
      await flushRunState('混合投递池等待来源重试')
      return 'finished'
    }
    if (result === 'detailRefused') {
      if (
        !(await recoverFromDetailRefusal(
          task,
          runToken,
          deliver.terminalError || '详情接口连续被拒',
        ))
      ) {
        await flushRunState('混合投递池详情恢复等待')
        return 'finished'
      }
      return 'continue'
    }
    if (result === 'terminalError') {
      markTerminalFailure(deliver.terminalError || '岗位处理发生运行错误')
      await flushRunState('混合投递池运行错误')
      return 'finished'
    }
    if (result === 'stopped' || common.deliverStop) {
      await flushRunState(
        stopReason === 'manual-stop' ? '混合投递池手动停止' : '混合投递池等待重连',
      )
      return 'finished'
    }
    saveDeliveryTask(task, task.id)
    return 'continue'
  }

  async function resumeActiveDeliveryBatch(task: DeliveryTask, runToken: DeliveryRunToken) {
    const activeBatch = task.activeBatch
    if (activeBatch == null) return null
    deferStaleCredentialJobs()
    if (findFirstCredentialBlockedJob(task) != null) {
      const recovered = await recoverFromDetailRefusal(
        task,
        runToken,
        '恢复 FIFO 批次前发现仍有岗位等待刷新凭据',
      )
      if (!recovered) {
        await flushRunState('恢复批次详情恢复等待')
        return 'finished' as const
      }
    }
    const items = getPendingActiveDeliveryBatchItems(task)
    const skippedCount = activeBatch.items.length - items.length
    if (items.length === 0) {
      logBatchDiagnostic('未完成 FIFO 批次已无待处理岗位', {
        ...summarizeTask(task),
        batchId: activeBatch.id,
        skippedCount,
        nextAction: '清理批次检查点并继续消费投递池',
      })
      delete task.activeBatch
      await saveAndCheckpointDeliveryTask(task, '空 FIFO 批次清理检查点写入失败')
      return 'continue' as const
    }

    logBatchDiagnostic('恢复未完成 FIFO 批次', {
      ...summarizeTask(task),
      batchId: activeBatch.id,
      originalSize: activeBatch.items.length,
      remainingSize: items.length,
      skippedCount,
      items: items.map(({ source, item }) => ({ source, encryptJobId: item.encryptJobId })),
    })
    const result = await runDeliveryBatch(task, runToken, items, '恢复批次')
    logBatchDiagnostic(
      result === 'completed' ? '恢复的 FIFO 批次处理完成' : '恢复的 FIFO 批次处理返回',
      {
        ...summarizeTask(task),
        batchId: activeBatch.id,
        result,
      },
    )
    if (result === 'completed' || result === 'sourceLimit') {
      delete task.activeBatch
      await saveAndCheckpointDeliveryTask(task, '恢复批次完成检查点写入失败')
    }
    if (result === 'sourceLimit') {
      requestDeliveryStop('daily-limit')
      await flushRunState('恢复批次触发每日额度完成')
      return 'finished' as const
    }
    if (result === 'rateLimited') {
      await backOffForRateLimit(task)
      await flushRunState('恢复批次触发频率限制')
      return 'finished' as const
    }
    if (result === 'aiUnavailable') {
      await pauseForUnavailableAi(task, 'AI 请求失败，投递已暂停')
      await flushRunState('恢复批次等待可用模型')
      return 'finished' as const
    }
    if (result === 'sessionUnavailable') {
      pauseForUnavailableSession('页面会话已失效，投递已暂停')
      await flushRunState('恢复批次等待页面刷新')
      return 'finished' as const
    }
    if (result === 'securityCheck') {
      pauseForSecurityCheck()
      await flushRunState('恢复批次等待安全校验')
      return 'finished' as const
    }
    if (result === 'sourceDeferred') {
      await deferForSourceRetry(task, '本地动作队列暂时拥塞，稍后自动继续')
      await flushRunState('恢复批次等待来源重试')
      return 'finished' as const
    }
    if (result === 'detailRefused') {
      if (
        !(await recoverFromDetailRefusal(
          task,
          runToken,
          deliver.terminalError || '详情接口连续被拒',
        ))
      ) {
        await flushRunState('恢复批次详情恢复等待')
        return 'finished' as const
      }
      return 'continue' as const
    }
    if (result === 'terminalError') {
      markTerminalFailure(deliver.terminalError || '恢复批次处理发生运行错误')
      await flushRunState('恢复批次运行错误')
      return 'finished' as const
    }
    if (result === 'stopped' || common.deliverStop) {
      await flushRunState(stopReason === 'manual-stop' ? '恢复批次手动停止' : '恢复批次等待重连')
      return 'finished' as const
    }
    return 'continue' as const
  }

  return {
    conf,
    todayData,
    dailyDeliveryLimit,
    getConfiguredSourcePool,
    log,
    currentLocalDate,
    getConfiguredSourceWeight,
    deliver,
    sourceLabelMap,
    controlCommand,
    pendingManualControl,
    common,
    durableDeliveryTask,
    getExecutionFormData,
    pauseDeliver,
    stopDeliver,
    resumeFromPause,
    startBatch,
  }
}
