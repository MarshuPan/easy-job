import { getRootVue } from '@/composables/useVue'
import { rankRefillSources } from '@/delivery/acquisition/decide'
import { estimateSupplyPolicy, SupplyRefillSchedule } from '@/delivery/acquisition/supply'
import {
  buildDeliveryQueueConfigScope,
  normalizeDeliverySourceKey,
} from '@/delivery/configSnapshot'
import type { DeliveryRun as DeliveryRunToken } from '@/delivery/lifecycle'
import { counter } from '@/message'
import { reportDeliveryAcquire, reportDeliveryWait } from '@/stores/deliveryActivity'
import { jobList, type MyJobListData } from '@/stores/jobs'
import { AgentMessage } from '@/ui/instrument'
import { createAccountStorageKey } from '@/utils/accountStorage'
import { acquireBossAction } from '@/utils/actionGateStore'
import { withoutBossSecurityCheckParam } from '@/utils/bossPageState'
import { sampleHumanDelayMs } from '@/utils/humanPace'
import { logger } from '@/utils/logger'
import { buildBossSearchUrls } from '@/utils/searchConditions'

import { needsCredentialRefresh } from '../utils/credentialAge'
import {
  findNextRunnableTaskStepIndex,
  findNextTaskStepIndexBySource,
  getDeliverableJobs,
  getDeliveryJobKey,
  getDeliveryJobOrder,
  getDeliveryJobSource,
  getNextTaskStepRetryAt,
  getTaskStepLabel,
  hasPrefetchableStep,
  isSameNavigationLocation,
  isSameTaskStep,
  isTaskStepRunnable,
  summarizePools,
} from '../utils/deliveryEngine'
import {
  getDeliveryLimit,
  hasDailyDeliveryRemaining,
  inferDeliveryLimitSource,
  setDeliveryLimitSourceOverride,
  type DeliveryLimitSource,
} from '../utils/deliveryLimit'
import {
  buildDeliveryBatchPlan,
  canCaptureIntoDeliveryPool,
  dedupeDeliverySourcePools,
  orderDeliveryQueue,
} from '../utils/deliveryQueue'
import {
  advanceDeliveryTaskCycleProgress,
  createDeliveryTask,
  findNextWarmupStepIndex,
  getCurrentTaskStep,
  getDefaultGroupUrl,
  markCurrentStepDone,
  markWarmupStepAttempted,
  rotateToNextTaskStep,
  saveDeliveryTask,
  touchDeliveryTaskHeartbeat,
  type DeliveryTask,
} from '../utils/deliveryTask'
import {
  extractJobExpectations,
  filterJobsByGroupTargets,
  findNativeJobExpectationOption,
  getEnabledJobExpectations,
  getExpectationLabel,
  getInitialJobExpectation,
  getJobGroupTargetId,
  getJobSourceLabel,
  getRecommendationJobExpectation,
  isGroupExpectationListReady,
  readNativeJobExpectationOptions,
  type JobExpectation,
} from '../utils/jobExpectations'
import { diffJobListSnapshot, type JobListSnapshot } from '../utils/jobListDelta'
import type { DeliveryServices } from './deliveryServices'
import type { DeliveryWorker } from './deliveryWorker'

interface AcquisitionControl {
  canContinueDeliveryRun(token: DeliveryRunToken): boolean
  scheduleDeliveryResumeAt(retryAt: number): void
  markTerminalFailure(message: string): void
  waitForDeliveryDelay(seconds: number): Promise<void>
  isMounted(): boolean
  flushRunState(reason?: string): Promise<void>
}
export function createDeliveryAcquisition(
  services: DeliveryServices,
  worker: DeliveryWorker,
  control: AcquisitionControl,
) {
  const {
    conf,
    common,
    activeRun,
    todayData,
    log,
    deliver,
    sourceLabelMap,
    logBatchDiagnostic,
    page,
    deliveryReconnectRetryMs,
    user,
    summarizeTask,
    pager,
    initPager,
    next,
    deliveryRuntimeInstanceId,
  } = services
  const {
    getExecutionFormData,
    getCurrentAccountUid,
    readCurrentAccountDeliveryTask,
    saveAndCheckpointDeliveryTask,
    checkpointPersistentDeliveryTask,
  } = worker
  const {
    canContinueDeliveryRun,
    scheduleDeliveryResumeAt,
    markTerminalFailure,
    waitForDeliveryDelay,
    flushRunState,
  } = control
  /**
   * 翻页间隔：中位数与 p90（秒）。
   *
   * 精确到毫秒的等周期翻页本身就是机器特征，比间隔短更容易被认出来。取重尾分布而不是
   * 固定值加均匀抖动：大部分翻页比中位数还快，偶尔一次很慢——这既是真人的形状，
   * 均值也低于原来固定的 60 秒。
   */
  const builtInDeliveryPageNextTypicalSeconds = 45
  const builtInDeliveryPageNextP90Seconds = 90
  const builtInDeliveryPageLoadTimeoutMs = 30_000
  const builtInDeliveryPageRuntimeRefreshIntervalMs = 5000
  const resumeNavigationPendingTimeoutMs = 15000
  const deliveryQueueBatchSize = 10
  // 水位和目标容量由当前任务的真实消耗速度估算；倒计时可与岗位等待重叠。
  const supplyRefillSchedule = new SupplyRefillSchedule()
  let supplyObservationTaskId: string | undefined
  let refillDurations: number[] = []
  // 空池允许有界地跨过重复页；任何一页拿到可处理岗位就交还执行。
  const sourcePoolPrefetchMaxPages = 3
  const sourcePoolPrefetchPageTimeoutMs = 30_000
  function getDeliveryQueueSnapshot() {
    void jobList.deliveryQueueRevision
    if (typeof jobList.readDeliveryQueueSnapshot === 'function') {
      return jobList.readDeliveryQueueSnapshot()
    }
    return {
      sources: {
        group: jobList.listBySource('group'),
        search: jobList.listBySource('search'),
      },
    }
  }
  let boundBossRuntimeVue: unknown
  const searchRotationStorageKey = 'local:web-geek-job-SearchRotation'

  interface SearchRotationState {
    nextDirectionKey: string
  }

  function getConfiguredSourceWeight(source: DeliveryLimitSource) {
    const formData = getExecutionFormData()
    const sourceConfig = formData.jobSources
    if (sourceConfig == null) return getDeliveryLimit(formData, source)
    if (
      source === 'search' &&
      (!sourceConfig.searchEnabled || formData.searchConditions?.directions.length === 0)
    ) {
      return 0
    }
    if (
      source === 'group' &&
      sourceConfig.expectationsInitialized &&
      sourceConfig.enabledExpectIds.length === 0 &&
      sourceConfig.recommendEnabled === false
    ) {
      return 0
    }
    return getDeliveryLimit(formData, source)
  }

  function getConfiguredSourcePool(source: DeliveryLimitSource) {
    const jobs = getDeliveryQueueSnapshot().sources[source]
    const sourceConfig = getExecutionFormData().jobSources
    if (sourceConfig == null) return jobs
    if (source === 'search') {
      return sourceConfig.searchEnabled ? jobs : []
    }
    if (!sourceConfig.expectationsInitialized) return jobs
    return filterJobsByGroupTargets(
      jobs,
      sourceConfig.enabledExpectIds,
      sourceConfig.recommendEnabled !== false,
    )
  }

  function getSupplyPolicy(task = readCurrentAccountDeliveryTask()) {
    if (task?.id !== supplyObservationTaskId) {
      supplyObservationTaskId = task?.id
      refillDurations = []
    }
    return estimateSupplyPolicy(
      task ? deliver.getProcessingDurations(task.id) : [],
      refillDurations,
    )
  }

  function getPendingSupplyPools() {
    return dedupeDeliverySourcePools(
      {
        group: getDeliverableJobs(getConfiguredSourcePool('group')),
        search: getDeliverableJobs(getConfiguredSourcePool('search')),
      },
      getDeliveryJobKey,
      getDeliveryJobSource,
    )
  }

  /** 只安排时间；实际操作列表和路由必须等当前岗位完整结束。 */
  function planSupplyRefill(task: DeliveryTask, runToken: DeliveryRunToken) {
    if (!canContinueDeliveryRun(runToken) || !hasDailyDeliveryRemaining(todayData)) return false
    const pools = getPendingSupplyPools()
    const policy = getSupplyPolicy(task)
    if (
      pools.group.length + pools.search.length >= policy.lowWaterMark ||
      !(['group', 'search'] as const).some(
        (source) => getConfiguredSourceWeight(source) > 0 && hasPrefetchableStep(task, source),
      )
    ) {
      supplyRefillSchedule.clear(task.id)
      return false
    }
    const previousReadyAt = supplyRefillSchedule.getReadyAt(task.id)
    const readyAt =
      previousReadyAt ??
      supplyRefillSchedule.schedule(
        task.id,
        sampleHumanDelayMs(builtInDeliveryPageNextTypicalSeconds * 1000, {
          p90Ms: builtInDeliveryPageNextP90Seconds * 1000,
          minMs: 8000,
          maxMs: 4 * 60_000,
        }),
      )
    if (previousReadyAt == null) {
      logBatchDiagnostic('投递池按耗时计划补给', {
        pending: pools.group.length + pools.search.length,
        estimatedCoverageSeconds: Math.round(
          ((pools.group.length + pools.search.length) * policy.jobMs) / 1000,
        ),
        averageJobSeconds: Math.round(policy.jobMs / 1000),
        estimatedRefillSeconds: Math.round(policy.refillMs / 1000),
        lowWaterMark: policy.lowWaterMark,
        targetSize: policy.targetSize,
        readyAt,
      })
    }
    return Date.now() >= readyAt
  }

  function captureCurrentPageToDeliveryPool(
    source: DeliveryLimitSource = inferDeliveryLimitSource(),
    groupTargetId?: string,
    searchDirectionOverride?: string,
  ) {
    const currentTask = readCurrentAccountDeliveryTask()
    const currentStep = currentTask == null ? undefined : getCurrentTaskStep(currentTask)
    const taskGroupTargetId = currentStep?.expectation?.id
    const resolvedGroupTargetId =
      source === 'group'
        ? groupTargetId || taskGroupTargetId || getCurrentGroupTargetId() || undefined
        : undefined
    const searchDirection =
      source === 'search'
        ? searchDirectionOverride ||
          currentStep?.searchDirection ||
          new URL(location.href).searchParams.get('query') ||
          undefined
        : undefined
    // 搜索来源必须能说清「这一页是按哪个方向搜出来的」。取不到方向说明当前页根本不是某次
    // 搜索的结果——真机上就是一个只带 salary 筛选、没有 query 的岗位列表页，整页被原样收进
    // 投递池，于是「运营总监」「政府关系」这种和求职方向毫无关系的岗位混了进来，还各自烧掉
    // 一次详情请求和一次 AI 调用。
    //
    // 真实的搜索步骤一定带 searchDirection（见 deliveryTask 的步骤构造），所以这里拦掉的
    // 只有「哪儿都没有方向」这一种情况。调用方忽略返回值、无论如何都继续，拦掉是安全的。
    if (!canCaptureIntoDeliveryPool(source, searchDirection)) {
      logBatchDiagnostic('当前页没有可归属的搜索方向，未入池', {
        source,
        listLength: jobList._list.value.length,
        url: location.href,
      })
      return 0
    }
    // 名字在这一刻是确定的（正在处理的就是这个期望），刻进岗位后就不再依赖启用列表。
    const resolvedGroupName =
      resolvedGroupTargetId == null
        ? undefined
        : getJobSourceLabel(
            'group',
            { deliveryGroupTargetIds: [resolvedGroupTargetId] },
            conf.availableJobExpectations,
          )
    const added = jobList.captureCurrentPageToDeliveryPool(
      source,
      resolvedGroupTargetId,
      searchDirection,
      undefined,
      resolvedGroupName === '求职期望' ? undefined : resolvedGroupName,
      Math.max(1, Number(page.value.page) || 1),
    )
    if (added > 0) {
      logBatchDiagnostic('当前页面岗位已写入投递池', {
        source,
        added,
        listLength: jobList._list.value.length,
        page: Number(page.value.page) || null,
        firstJobId: jobList._list.value[0]?.encryptJobId ?? '',
        groupTargetId: resolvedGroupTargetId ?? null,
      })
    }
    return added
  }

  /**
   * 首次使用求职期望来源时，把平台上的期望列表写入配置并选定默认启用项。
   *
   * 只能在手动启动路径调用：它会写运行配置，而后台在投递任务登记后会拒绝一切
   * 配置写入。补池换轮若走到这里，`confPersist` 必然失败，进而把整个投递任务
   * 判成任务级错误终止（契约 §6 要求这类失败只在自身边界内降级）。
   */
  async function ensureJobExpectationsInitialized(runToken: DeliveryRunToken) {
    // 明确使用 live store：此时任务尚未登记，写配置是合法的。
    const formData = conf.formData
    const sourceConfig = formData.jobSources
    if (sourceConfig == null || getDeliveryLimit(formData, 'group') <= 0) return true
    if (sourceConfig.expectationsInitialized && sourceConfig.enabledExpectIds.length === 0) {
      return true
    }

    const resume = await user.getUserResumeData()
    if (!canContinueDeliveryRun(runToken)) return true
    const availableExpectations = extractJobExpectations(resume)
    const previousExpectations = JSON.stringify(conf.availableJobExpectations)
    const previousJobSources = JSON.stringify(sourceConfig)
    conf.setAvailableJobExpectations(availableExpectations)
    if (!sourceConfig.expectationsInitialized) {
      const initialExpectation = getInitialJobExpectation(availableExpectations)
      sourceConfig.enabledExpectIds = initialExpectation ? [initialExpectation.id] : []
      sourceConfig.expectationsInitialized = true
    }
    if (
      previousExpectations === JSON.stringify(conf.availableJobExpectations) &&
      previousJobSources === JSON.stringify(sourceConfig)
    ) {
      return true
    }
    return conf.confPersist()
  }

  /**
   * 构造本轮取岗任务。每轮补池都会调用，因此必须保持为纯读：
   * 不写运行配置、不改运行快照。期望的初始化由 ensureJobExpectationsInitialized 负责。
   */
  async function createCombinedTask() {
    const accountUid = getCurrentAccountUid()
    if (accountUid == null) throw new Error('账号信息尚未就绪')
    const formData = getExecutionFormData()
    const sourceConfig = formData.jobSources
    const searchConditions = formData.searchConditions
    const configuredExpectIds = sourceConfig?.enabledExpectIds ?? []
    const enabledExpectations: JobExpectation[] =
      sourceConfig?.recommendEnabled !== false ? [getRecommendationJobExpectation()] : []
    if (
      sourceConfig != null &&
      getDeliveryLimit(formData, 'group') > 0 &&
      configuredExpectIds.length > 0
    ) {
      // 每轮都重新读取平台期望（恢复场景下页面刚加载，内存里可能是空的）。
      // 这是纯读；setAvailableJobExpectations 只写内存，不触发持久化，运行中安全。
      const availableExpectations = extractJobExpectations(await user.getUserResumeData())
      conf.setAvailableJobExpectations(availableExpectations)
      enabledExpectations.push(
        ...getEnabledJobExpectations(availableExpectations, configuredExpectIds),
      )
      const availableIds = new Set(availableExpectations.map((item) => item.id))
      const missingExpectIds = configuredExpectIds.filter((id) => !availableIds.has(id))
      if (missingExpectIds.length > 0) {
        logBatchDiagnostic('部分已配置求职期望已不存在，本次已跳过', {
          missingExpectIds,
          availableExpectIds: availableExpectations.map((item) => item.id),
        })
      }
    }
    const currentGroupExpectId =
      inferDeliveryLimitSource() === 'group' ? getCurrentGroupTargetId() : undefined
    const searchUrls = searchConditions == null ? undefined : buildBossSearchUrls(searchConditions)
    const searchRotation =
      hasSourceRemaining('search') && searchUrls && searchUrls.length > 0
        ? await readSearchRotationState(accountUid)
        : null
    jobList.setConfigScope?.(buildDeliveryQueueConfigScope(formData))
    const task = createDeliveryTask({
      accountUid,
      currentSource: inferDeliveryLimitSource(),
      currentUrl: location.href,
      currentGroupExpectId,
      searchUrl: undefined,
      searchUrls,
      searchCursorKey: searchRotation?.nextDirectionKey ?? '',
      groupUrl: getDefaultGroupUrl(),
      groupExpectations: sourceConfig == null ? undefined : enabledExpectations,
      hasRemaining: hasSourceRemaining,
    })
    if (task != null) {
      task.cycleStartedSuccess = todayData.success
      task.cycleStartedTotal = todayData.total
    }
    return task
  }

  /**
   * 换轮结果需要区分「已安排重试」和「已终止」：两者都不能继续本轮循环，但只有后者
   * 是错误。以前统一返回 false，调用方无法分辨，于是把等待重试的任务判成任务级错误。
   */
  type AcquisitionRestartOutcome = 'continue' | 'waiting' | 'stopped'

  async function restartAcquisitionCycle(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
  ): Promise<AcquisitionRestartOutcome> {
    if (!canContinueDeliveryRun(runToken) || !hasDailyDeliveryRemaining(todayData)) return 'stopped'
    const previousCycle = task.acquisitionCycle ?? 1
    const { madeProgress, noProgressCycles } = advanceDeliveryTaskCycleProgress(task, todayData)
    // 本轮取岗失败属于岗位/来源边界内的问题（读简历、读轮转位置都可能临时失败），
    // 按契约 §6 应当重试或降级，不能升级成任务级错误把整个投递任务终止。
    let nextCycle: DeliveryTask | null
    try {
      nextCycle = await createCombinedTask()
    } catch (error) {
      const retryAt = Date.now() + deliveryReconnectRetryMs
      task.retryAt = retryAt
      saveDeliveryTask(task, task.id)
      logBatchDiagnostic('本轮取岗准备失败，任务保持运行并稍后重试', {
        ...summarizeTask(task),
        previousCycle,
        error: error instanceof Error ? error.message : String(error),
        retryAt,
      })
      scheduleDeliveryResumeAt(retryAt)
      return 'waiting'
    }
    if (nextCycle == null) {
      const retryAt =
        Date.now() + Math.min(15 * 60_000, 60_000 * 2 ** Math.min(4, noProgressCycles))
      task.retryAt = retryAt
      saveDeliveryTask(task, task.id)
      logBatchDiagnostic('暂时没有可继续使用的岗位来源，保留任务并等待补充', {
        ...summarizeTask(task),
        previousCycle,
        noProgressCycles,
        retryAt,
      })
      scheduleDeliveryResumeAt(retryAt)
      return 'waiting'
    }

    task.currentIndex = nextCycle.currentIndex
    task.steps = nextCycle.steps
    task.groupExpectationCursorId =
      task.groupExpectationCursorId ?? nextCycle.groupExpectationCursorId
    task.poolWarmup = nextCycle.poolWarmup
    task.searchRotation = nextCycle.searchRotation
    task.runtimeHeartbeat = undefined
    task.acquisitionCycle = previousCycle + 1
    const retryDelaySeconds =
      noProgressCycles > 0 ? Math.min(900, 60 * 2 ** Math.min(4, noProgressCycles - 1)) : 0
    task.retryAt = retryDelaySeconds > 0 ? Date.now() + retryDelaySeconds * 1000 : undefined
    if (!saveDeliveryTask(task, task.id)) {
      markTerminalFailure('下一轮取岗检查点写入失败')
      return 'stopped'
    }
    await persistSearchRotation(task)
    await checkpointPersistentDeliveryTask(task)
    logBatchDiagnostic('上一轮投递池已处理完，开始补充下一轮岗位', {
      ...summarizeTask(task),
      previousCycle,
      acquisitionCycle: task.acquisitionCycle,
      madeProgress,
      noProgressCycles,
    })

    if (noProgressCycles > 0) {
      logBatchDiagnostic('本轮没有可处理岗位，任务保持运行并等待重新取岗', {
        ...summarizeTask(task),
        retryDelaySeconds,
      })
      scheduleDeliveryResumeAt(task.retryAt ?? Date.now())
      return 'waiting'
    }
    return canContinueDeliveryRun(runToken) ? 'continue' : 'stopped'
  }

  async function readSearchRotationState(accountUid: string): Promise<SearchRotationState> {
    try {
      const stored = await counter.storageGet<unknown>(
        createAccountStorageKey(searchRotationStorageKey, accountUid),
        null,
      )
      if (
        typeof stored === 'object' &&
        stored != null &&
        !Array.isArray(stored) &&
        typeof (stored as { nextDirectionKey?: unknown }).nextDirectionKey === 'string'
      ) {
        return {
          nextDirectionKey: (stored as { nextDirectionKey: string }).nextDirectionKey.trim(),
        }
      }
      return { nextDirectionKey: '' }
    } catch (error) {
      logBatchDiagnostic('搜索词轮转位置读取失败，本次从首个搜索词开始', {
        error: error instanceof Error ? error.message : String(error),
      })
      return { nextDirectionKey: '' }
    }
  }

  async function persistSearchRotation(task: DeliveryTask) {
    const nextDirectionKey = task.searchRotation?.nextDirectionKey
    if (!nextDirectionKey) return
    try {
      const storageKey = createAccountStorageKey(searchRotationStorageKey, task.accountUid)
      await counter.storageSet<SearchRotationState>(storageKey, { nextDirectionKey })
      logBatchDiagnostic('搜索词轮转位置已保存', {
        selectedDirections: task.searchRotation?.selectedDirections ?? [],
        nextDirectionKey,
      })
    } catch (error) {
      logBatchDiagnostic('搜索词轮转位置保存失败，本次投递继续', {
        selectedDirections: task.searchRotation?.selectedDirections ?? [],
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  function getCurrentGroupTargetId() {
    const root = document.querySelector<HTMLElement>('.c-expect-select')
    const activeOption = root
      ? readNativeJobExpectationOptions(root).find((option) => option.active)
      : null
    if (activeOption?.id) return activeOption.id

    const targetIds = new Set(
      jobList._list.value
        .map(getJobGroupTargetId)
        .filter((targetId): targetId is string => targetId != null),
    )
    return targetIds.size === 1 ? [...targetIds][0] : ''
  }

  function hasSourceRemaining(source: DeliveryLimitSource) {
    return hasDailyDeliveryRemaining(todayData) && getConfiguredSourceWeight(source) > 0
  }

  function getValidAutoResumeNavigation(step: DeliveryTask['steps'][number]) {
    const attempt = step.resumeNavigationAttempt
    if (attempt?.targetUrl !== step.url) return null

    const attemptAgeMs = Date.now() - attempt.at
    const onFromUrl = isSameNavigationLocation(location.href, attempt.fromUrl)
    const onTargetUrl =
      step.source === 'search'
        ? isSearchStepLocation(step, location.href)
        : isSameNavigationLocation(location.href, attempt.targetUrl)
    if (
      attemptAgeMs < 0 ||
      attemptAgeMs >= resumeNavigationPendingTimeoutMs ||
      (!onFromUrl && !onTargetUrl)
    ) {
      return null
    }

    return {
      attempt,
      attemptAgeMs,
      onFromUrl,
      onTargetUrl,
    }
  }

  function isSearchStepLocation(step: DeliveryTask['steps'][number], href = location.href) {
    if (step.source !== 'search') return false
    try {
      const actual = new URL(href, location.origin)
      const target = new URL(step.url, location.origin)
      if (!['/web/geek/job', '/web/geek/jobs'].includes(actual.pathname)) return false
      for (const key of ['query', 'city', 'salary', 'experience', 'degree', 'jobType']) {
        const expected = target.searchParams.get(key)
        if (expected != null && actual.searchParams.get(key) !== expected) return false
      }
      return Boolean(target.searchParams.get('query')?.trim())
    } catch {
      return isSameNavigationLocation(href, step.url)
    }
  }

  function prepareStepNavigation(task: DeliveryTask, step: DeliveryTask['steps'][number]) {
    const existingAttempt = step.resumeNavigationAttempt
    if (
      existingAttempt?.targetUrl === step.url &&
      Date.now() - existingAttempt.at < resumeNavigationPendingTimeoutMs &&
      isSameNavigationLocation(location.href, existingAttempt.fromUrl)
    ) {
      saveDeliveryTask(task, task.id)
      return existingAttempt
    }

    if (step.source === 'search') {
      step.poolSizeAtEntry = getDeliverableJobs(getConfiguredSourcePool('search')).length
    }
    step.resumeNavigationAttempt = {
      at: Date.now(),
      fromUrl: location.href,
      targetUrl: step.url,
    }
    saveDeliveryTask(task, task.id)
    return step.resumeNavigationAttempt
  }

  function isCurrentJobListKnownEmpty() {
    if (jobList._list.value.length > 0) return false
    const pageState = page.value as {
      count?: unknown
      pageCount?: unknown
      total?: unknown
      totalCount?: unknown
      totalPage?: unknown
    }
    return [
      pageState.total,
      pageState.totalCount,
      pageState.count,
      pageState.pageCount,
      pageState.totalPage,
    ]
      .map(Number)
      .some((value) => Number.isFinite(value) && value === 0)
  }

  async function waitForJobListReady(source: DeliveryLimitSource, groupTargetId?: string) {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      if (jobList._list.value.length > 0) {
        captureCurrentPageToDeliveryPool(source, groupTargetId)
        return true
      }
      if (isCurrentJobListKnownEmpty()) return true
      await waitForDeliveryDelay(0.5)
    }
    return false
  }

  async function waitForJobListChanged(
    beforePageSnapshot: JobListSnapshot,
    options: { allowRevisionOnly?: boolean } = {},
  ) {
    const startedAt = Date.now()
    const deadline = startedAt + builtInDeliveryPageLoadTimeoutMs
    let nextRuntimeRefreshAt = startedAt
    while (Date.now() < deadline) {
      if (common.deliverStop) return false
      const currentPageSnapshot = getCurrentJobListSnapshot()
      const delta = diffJobListSnapshot(beforePageSnapshot, currentPageSnapshot)
      const responded = delta.responded || (options.allowRevisionOnly && delta.listRevisionChanged)
      if (responded) {
        await refreshBossRuntimeBinding('下一页岗位列表已进入插件状态')
        logPaginationDiagnostic('下一页岗位列表已加载', {
          previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
          currentFirstJobId: currentPageSnapshot.jobIds[0] ?? '',
          addedJobCount: delta.addedJobIds.length,
          listLength: jobList._list.value.length,
          page: Number(page.value.page) || null,
          waitedMs: Date.now() - startedAt,
          timeoutMs: builtInDeliveryPageLoadTimeoutMs,
        })
        return true
      }
      if (Date.now() >= nextRuntimeRefreshAt) {
        await refreshBossRuntimeBinding('等待下一页岗位列表加载')
        nextRuntimeRefreshAt = Date.now() + builtInDeliveryPageRuntimeRefreshIntervalMs
      }
      await waitForDeliveryDelay(0.5)
    }
    logPaginationDiagnostic('等待下一页岗位列表超时', {
      previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
      currentFirstJobId: jobList._list.value[0]?.encryptJobId ?? '',
      listLength: jobList._list.value.length,
      page: Number(page.value.page) || null,
      waitedMs: Date.now() - startedAt,
      timeoutMs: builtInDeliveryPageLoadTimeoutMs,
    })
    return false
  }

  async function refreshCurrentJobListForDetailRecovery(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
  ) {
    const blockedJob = findFirstCredentialBlockedJob(task)
    const origin = blockedJob?.deliveryCredentialOrigin
    if (blockedJob == null) return true
    reportDeliveryAcquire('刷新岗位列表')
    if (origin == null) {
      deferCredentialRefreshJob(blockedJob, '缺少原始来源，等待后续列表重新发现')
      logPaginationDiagnostic('FIFO 受阻岗位缺少来源，已跳过并等待重新发现', {
        encryptJobId: blockedJob.encryptJobId,
        queueOrder: blockedJob.deliveryQueueOrder ?? null,
      })
      return true
    }
    const stepIndex = findCredentialOriginStepIndex(task, origin)
    if (stepIndex < 0) {
      deferCredentialRefreshJob(blockedJob, '原始来源已不在当前任务，等待后续列表重新发现')
      logPaginationDiagnostic('FIFO 受阻岗位来源已不在任务中，已等待重新发现', {
        encryptJobId: blockedJob.encryptJobId,
        source: origin.source,
        queueOrder: blockedJob.deliveryQueueOrder ?? null,
      })
      return true
    }
    const step = task.steps[stepIndex]
    if (step == null || !canContinueDeliveryRun(runToken)) return false

    task.currentIndex = stepIndex
    step.status = 'running'
    step.prefetchExhausted = false
    saveDeliveryTask(task, task.id)

    if (
      inferDeliveryLimitSource() !== step.source ||
      (step.source === 'search' && !isSearchStepLocation(step))
    ) {
      const navigated = await navigateToStep(step.url, '详情接口拒绝后刷新当前来源', runToken)
      if (!navigated || !canContinueDeliveryRun(runToken)) return false
    }
    setDeliveryLimitSourceOverride(step.source)
    const expectationReady = await ensureGroupExpectationStep(
      step,
      runToken,
      '详情接口拒绝后刷新求职期望',
    )
    if (!expectationReady || !canContinueDeliveryRun(runToken)) return false
    if (!(await refreshBossRuntimeBinding('详情接口拒绝后准备重新加载列表'))) return false

    const beforePageSnapshot = getCurrentJobListSnapshot()
    const targetPage = Math.max(1, origin?.page ?? (Number(page.value.page) || 1))
    const acquired = await acquireBossAction('pageNext', {
      shouldAbort: () => common.deliverStop,
      onWait: (waitMs) => logPaginationDiagnostic('详情恢复刷新被闸门限速', { waitMs }),
    })
    if (!acquired || !canContinueDeliveryRun(runToken)) return false
    try {
      await Promise.resolve(pager.reload(targetPage))
    } catch (error) {
      logPaginationDiagnostic('详情恢复刷新当前列表失败', {
        error: error instanceof Error ? error.message : String(error),
        source: step.source,
      })
      return false
    }
    // A deliberate credential-refresh reload may legitimately keep the same
    // job IDs while replacing the underlying credentials. The normal next-page
    // path stays strict and requires a visible ID transition.
    const changed = await waitForJobListChanged(beforePageSnapshot, {
      allowRevisionOnly: true,
    })
    if (!changed || !canContinueDeliveryRun(runToken)) return false
    captureCurrentPageToDeliveryPool(
      step.source,
      step.source === 'group' ? origin?.groupTargetId || step.expectation?.id : undefined,
      step.source === 'search' ? step.searchDirection : undefined,
    )
    const refreshedJob = blockedJob == null ? null : jobList.get?.(blockedJob.encryptJobId)
    if (
      blockedJob != null &&
      (refreshedJob == null || refreshedJob.credentialRefreshRequired === true)
    ) {
      deferCredentialRefreshJob(blockedJob, '原始列表已找不到该岗位，等待后续列表重新发现')
      logPaginationDiagnostic('详情恢复刷新未找到 FIFO 受阻岗位', {
        encryptJobId: blockedJob.encryptJobId,
        source: step.source,
        targetPage,
      })
      return true
    }
    return blockedJob == null || refreshedJob != null
  }

  function findFirstCredentialBlockedJob(task: DeliveryTask) {
    const orderedIds = task.activeBatch?.items ?? []
    if (orderedIds.length > 0) {
      for (const { source, encryptJobId } of orderedIds) {
        const item = jobList
          .listBySource(source)
          .find((candidate) => candidate.encryptJobId === encryptJobId)
        if (item?.credentialRefreshRequired === true) return item
      }
      // An active FIFO batch owns the recovery decision. An unrelated blocked
      // job elsewhere in the pool must not hold the current batch hostage.
      return undefined
    }
    return (['group', 'search'] as const)
      .flatMap((source) => jobList.listBySource(source))
      .filter((item) => item.credentialRefreshRequired === true)
      .sort((left, right) => (left.deliveryQueueOrder ?? 0) - (right.deliveryQueueOrder ?? 0))[0]
  }

  /**
   * 把凭据已放久的待投岗位一次性标成暂缓，不发任何请求。
   *
   * 原来要等岗位排到队首才发现过期：每发现一个就刷新一次第 1 页、再处理下一个过期的。
   * 真机上暂停 11 小时后恢复，投递池四十多个岗位全过期，就这样一个一个撞。标成暂缓后
   * 它们不再算可投，投递池变空就会去抓新列表；在新列表里重新出现的岗位带着新凭据，
   * 暂缓标记随之解除。
   */
  function deferStaleCredentialJobs(now = Date.now()) {
    let deferred = 0
    const task = readCurrentAccountDeliveryTask()
    const pools = getPendingSupplyPools()
    const activeItems = task == null ? [] : getPendingActiveDeliveryBatchItems(task)
    const activeKeys = new Set(activeItems.map(({ item }) => getDeliveryJobKey(item)))
    const ordered = [
      ...activeItems,
      ...orderDeliveryQueue({
        batchSize: deliveryQueueBatchSize,
        pools,
        weights: {
          group: getConfiguredSourceWeight('group'),
          search: getConfiguredSourceWeight('search'),
        },
        getItemKey: getDeliveryJobKey,
        getItemSource: getDeliveryJobSource,
        getItemOrder: getDeliveryJobOrder,
        getItemFreshness: (item) => item.fetchedAt,
      }).filter(({ item }) => !activeKeys.has(getDeliveryJobKey(item))),
    ]
    const queueWait = new Map<MyJobListData, number>()
    const { jobMs } = getSupplyPolicy(task)
    let waitMs = 0
    for (const { item } of ordered) {
      queueWait.set(item, waitMs)
      // 暂缓的岗位不继续占后续岗位的预计排队时间。
      if (!needsCredentialRefresh(item, now, waitMs)) waitMs += jobMs
    }
    for (const source of ['group', 'search'] as const) {
      for (const job of jobList.listBySource(source)) {
        // 已经在「等待刷新凭据」的岗位也要算进来：凭据放久了，刷新当前页找不回不在当前页的
        // 旧岗位，只能等新列表重新发现。1.3.13 真机上漏了它们，又占了一次重抓额度。
        const waitingForRefresh = job.credentialRefreshRequired === true
        if (!waitingForRefresh && getDeliverableJobs([job]).length === 0) continue
        if (!needsCredentialRefresh(job, now, queueWait.get(job) ?? 0)) continue
        deferCredentialRefreshJob(job, '列表凭据已过期，等待重新抓取列表后再投')
        deferred += 1
      }
    }
    if (deferred > 0) {
      log.info('投递任务', `${deferred} 个待投岗位的列表凭据余量不足，已暂缓，重新抓取列表后再投`)
    }
    return deferred
  }

  function deferCredentialRefreshJob(job: MyJobListData, message: string) {
    job.credentialRefreshRequired = false
    job.credentialRefreshDeferred = true
    job.status.setStatus('wait', message)
  }

  function findCredentialOriginStepIndex(
    task: DeliveryTask,
    origin: NonNullable<MyJobListData['deliveryCredentialOrigin']>,
  ) {
    const index = task.steps.findIndex((step) => {
      if (step.source !== origin.source) return false
      if (step.source === 'group') {
        return !origin.groupTargetId || step.expectation?.id === origin.groupTargetId
      }
      return (
        !origin.searchDirectionKey ||
        normalizeDeliverySourceKey(step.searchDirection ?? '') === origin.searchDirectionKey
      )
    })
    return index
  }

  async function refreshBossRuntimeBinding(reason: string) {
    const runtimeVue = document.querySelector<any>(
      '#wrap .page-job-wrapper,.job-recommend-main,.page-jobs-main',
    )?.__vue__
    if (runtimeVue != null && runtimeVue === boundBossRuntimeVue && pager.ready?.value === true) {
      return true
    }
    logPaginationDiagnostic('刷新BOSS页面运行时绑定', {
      reason,
      page: Number(page.value.page) || null,
      listLength: jobList._list.value.length,
      firstJobId: jobList._list.value[0]?.encryptJobId ?? '',
    })
    try {
      const signal = activeRun.value?.abort.signal
      await jobList.initJobList(getExecutionFormData(), signal)
      signal?.throwIfAborted()
      await initPager(signal)
      signal?.throwIfAborted()
      boundBossRuntimeVue =
        document.querySelector<any>('#wrap .page-job-wrapper,.job-recommend-main,.page-jobs-main')
          ?.__vue__ ?? runtimeVue
      logPaginationDiagnostic('BOSS页面运行时绑定刷新完成', {
        reason,
        page: Number(page.value.page) || null,
        listLength: jobList._list.value.length,
        firstJobId: jobList._list.value[0]?.encryptJobId ?? '',
      })
      return true
    } catch (error) {
      if (!control.isMounted() || activeRun.value?.abort.signal.aborted) return false
      logger.error('刷新BOSS页面运行时绑定失败', error)
      logPaginationDiagnostic('BOSS页面运行时绑定刷新失败', {
        reason,
        page: Number(page.value.page) || null,
        listLength: jobList._list.value.length,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
  }

  async function ensureGroupExpectationStep(
    step: DeliveryTask['steps'][number],
    runToken: DeliveryRunToken,
    reason: string,
  ) {
    const expectation = step.expectation
    if (step.source !== 'group' || expectation == null) return true

    const root = await waitForNativeExpectationRoot(runToken)
    if (!root) {
      logBatchDiagnostic('求职期望切换失败：未找到 BOSS 求职期望控件', {
        reason,
        expectId: expectation.id,
        expectation: getExpectationLabel(expectation),
      })
      return false
    }
    const option = findNativeJobExpectationOption(root, expectation)
    if (!option) {
      logBatchDiagnostic('求职期望切换失败：未找到已配置的求职期望', {
        reason,
        expectId: expectation.id,
        expectation: getExpectationLabel(expectation),
      })
      return false
    }

    const currentTargetIds = new Set(
      jobList._list.value
        .map(getJobGroupTargetId)
        .filter((targetId): targetId is string => targetId != null),
    )
    if (
      option.active &&
      jobList._list.value.length > 0 &&
      (currentTargetIds.size === 0 || currentTargetIds.has(expectation.id))
    ) {
      captureCurrentPageToDeliveryPool('group', expectation.id)
      return true
    }

    const beforeFirstJobId = jobList._list.value[0]?.encryptJobId ?? ''
    if (!option.active) {
      logBatchDiagnostic('正在切换求职期望', {
        reason,
        expectId: expectation.id,
        expectation: getExpectationLabel(expectation),
        nativeText: option.text,
      })
      option.element.click()
    }
    const ready = await waitForGroupExpectationReady(
      step,
      runToken,
      beforeFirstJobId,
      option.active,
      reason,
    )
    if (!ready) {
      logBatchDiagnostic('求职期望切换失败：岗位列表未就绪', {
        reason,
        expectId: expectation.id,
        expectation: getExpectationLabel(expectation),
        beforeFirstJobId,
        currentFirstJobId: jobList._list.value[0]?.encryptJobId ?? '',
      })
    }
    return ready
  }

  async function waitForNativeExpectationRoot(runToken: DeliveryRunToken) {
    const deadline = Date.now() + resumeNavigationPendingTimeoutMs
    while (Date.now() < deadline && canContinueDeliveryRun(runToken)) {
      const root = document.querySelector<HTMLElement>('.c-expect-select')
      if (root) return root
      await waitForDeliveryDelay(0.5)
    }
    return null
  }

  async function waitForGroupExpectationReady(
    step: DeliveryTask['steps'][number],
    runToken: DeliveryRunToken,
    previousFirstJobId: string,
    wasAlreadyActive: boolean,
    reason: string,
  ) {
    const expectation = step.expectation
    if (!expectation) return true
    const startedAt = Date.now()
    const deadline = startedAt + resumeNavigationPendingTimeoutMs
    let nextRuntimeRefreshAt = startedAt
    while (Date.now() < deadline && canContinueDeliveryRun(runToken)) {
      if (Date.now() >= nextRuntimeRefreshAt) {
        await refreshBossRuntimeBinding(`${reason}：读取求职期望岗位`)
        nextRuntimeRefreshAt = Date.now() + 2_000
      }
      const currentFirstJobId = jobList._list.value[0]?.encryptJobId ?? ''
      const currentTargetIds = new Set(
        jobList._list.value
          .map(getJobGroupTargetId)
          .filter((targetId): targetId is string => targetId != null),
      )
      const root = document.querySelector<HTMLElement>('.c-expect-select')
      const active = root
        ? findNativeJobExpectationOption(root, expectation)?.active === true
        : false
      const firstJobChanged =
        currentFirstJobId.length > 0 && currentFirstJobId !== previousFirstJobId
      if (
        isGroupExpectationListReady({
          active,
          currentFirstJobId,
          currentTargetIds,
          expectationId: expectation.id,
          listLength: jobList._list.value.length,
          previousFirstJobId,
          waitedMs: Date.now() - startedAt,
          wasAlreadyActive,
        })
      ) {
        captureCurrentPageToDeliveryPool('group', expectation.id)
        logBatchDiagnostic('求职期望岗位列表已就绪', {
          reason,
          expectId: expectation.id,
          expectation: getExpectationLabel(expectation),
          firstJobChanged,
          listLength: jobList._list.value.length,
          waitedMs: Date.now() - startedAt,
        })
        return true
      }
      if (active && isCurrentJobListKnownEmpty()) {
        logBatchDiagnostic('求职期望岗位列表为空', {
          reason,
          expectId: expectation.id,
          expectation: getExpectationLabel(expectation),
          waitedMs: Date.now() - startedAt,
        })
        return true
      }
      await waitForDeliveryDelay(0.5)
    }
    return false
  }

  function getPendingActiveDeliveryBatchItems(task: DeliveryTask) {
    const activeBatch = task.activeBatch
    if (activeBatch == null) return []
    const pools = {
      group: getConfiguredSourcePool('group'),
      search: getConfiguredSourcePool('search'),
    }
    const bySource = {
      group: new Map(pools.group.map((item) => [item.encryptJobId, item])),
      search: new Map(pools.search.map((item) => [item.encryptJobId, item])),
    }
    return activeBatch.items.flatMap(({ source, encryptJobId }) => {
      const item = bySource[source].get(encryptJobId)
      if (item == null || getDeliverableJobs([item]).length === 0) return []
      return [{ source, item }]
    })
  }

  async function warmupDeliveryPool(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    weights: Record<DeliveryLimitSource, number>,
    enabledSources: DeliveryLimitSource[],
  ) {
    const warmup = task.poolWarmup
    if (warmup == null || warmup.completed) return true

    const targetPoolPlan = buildDeliveryBatchPlan({
      batchSize: getSupplyPolicy(task).targetSize,
      weights,
    })
    logBatchDiagnostic('投递池首次补充开始', {
      ...summarizeTask(task),
      targetPoolPlan,
      attemptedStepIndexes: warmup.attemptedStepIndexes,
    })

    while (canContinueDeliveryRun(runToken)) {
      const pools = dedupeDeliverySourcePools(
        {
          group: getDeliverableJobs(getConfiguredSourcePool('group')),
          search: getDeliverableJobs(getConfiguredSourcePool('search')),
        },
        getDeliveryJobKey,
        getDeliveryJobSource,
      )
      const underfilledSources = rankRefillSources(
        {
          enabledSources,
          poolSizes: { group: pools.group.length, search: pools.search.length },
          targetPoolPlan,
          prefetchableSources: enabledSources,
          currentSource: inferDeliveryLimitSource(),
          lowWaterMark: getSupplyPolicy(task).lowWaterMark,
          warmupJustCompleted: false,
          readyBatchSize: 0,
          weights,
          processedBySource: processedTodayBySource(),
        },
        enabledSources.filter((source) => pools[source].length < targetPoolPlan[source]),
      )
      // 首次有岗位就开始，不为补满容量或来源比例阻塞处理。
      const pendingSize = pools.group.length + pools.search.length
      if (underfilledSources.length === 0 || pendingSize > 0) {
        warmup.completed = true
        saveDeliveryTask(task, task.id)
        logBatchDiagnostic('投递池首次补充完成', {
          ...summarizeTask(task),
          completionReason: 'target-reached',
          targetPoolPlan,
          pools: summarizePools(pools),
        })
        return true
      }

      const nextStepIndex = findNextWarmupStepIndex(task, underfilledSources)
      if (nextStepIndex < 0) {
        warmup.completed = true
        saveDeliveryTask(task, task.id)
        logBatchDiagnostic('投递池首次补充完成', {
          ...summarizeTask(task),
          completionReason: 'source-round-complete',
          targetPoolPlan,
          pools: summarizePools(pools),
          underfilledSources,
          attemptedStepIndexes: warmup.attemptedStepIndexes,
        })
        return true
      }

      const step = task.steps[nextStepIndex]
      markWarmupStepAttempted(task, nextStepIndex)
      const activated = await activateWarmupStep(task, nextStepIndex, runToken, {
        missingSources: underfilledSources,
        plan: targetPoolPlan,
        pools,
      })
      if (!canContinueDeliveryRun(runToken)) return false
      if (!activated && readCurrentAccountDeliveryTask()?.id !== task.id) return false
      if (!activated) {
        if (!warmup.attemptedStepIndexes.includes(nextStepIndex)) {
          warmup.attemptedStepIndexes.push(nextStepIndex)
        }
        saveDeliveryTask(task, task.id)
        logBatchDiagnostic('投递池首次补充跳过：来源未就绪', {
          ...summarizeTask(task),
          stepIndex: nextStepIndex,
          step: getTaskStepLabel(step),
          attemptedStepIndexes: warmup.attemptedStepIndexes,
        })
        continue
      }
      const prefetchResult = await prefetchCurrentSourcePool(task, step.source, runToken)
      if (!canContinueDeliveryRun(runToken)) return false
      if (
        prefetchResult.outcome === 'load-failed' ||
        prefetchResult.outcome === 'page-budget-reached'
      ) {
        deferAcquisitionStepForRetry(task, step, '本轮补池尚未获取可处理岗位，保留分页游标')
        if (!warmup.attemptedStepIndexes.includes(nextStepIndex)) {
          warmup.attemptedStepIndexes.push(nextStepIndex)
        }
        saveDeliveryTask(task, task.id)
        logBatchDiagnostic('投递池首次补充跳过：来源翻页加载失败', {
          ...summarizeTask(task),
          stepIndex: nextStepIndex,
          step: getTaskStepLabel(step),
          prefetchResult,
          attemptedStepIndexes: warmup.attemptedStepIndexes,
        })
        continue
      }
      if (prefetchResult.outcome === 'source-exhausted') {
        step.prefetchExhausted = true
        step.prefetchRetryAt = undefined
        step.status = 'done'
      }

      if (!warmup.attemptedStepIndexes.includes(nextStepIndex)) {
        warmup.attemptedStepIndexes.push(nextStepIndex)
      }
      saveDeliveryTask(task, task.id)
      logBatchDiagnostic('投递池首次补充步骤完成', {
        ...summarizeTask(task),
        stepIndex: nextStepIndex,
        step: getTaskStepLabel(step),
        activated,
        attemptedStepIndexes: warmup.attemptedStepIndexes,
      })
    }
    return false
  }

  async function activateWarmupStep(
    task: DeliveryTask,
    stepIndex: number,
    runToken: DeliveryRunToken,
    detail: {
      missingSources: DeliveryLimitSource[]
      plan: ReturnType<typeof buildDeliveryBatchPlan>
      pools: {
        group: MyJobListData[]
        search: MyJobListData[]
      }
    },
  ) {
    const step = task.steps[stepIndex]
    if (step == null) return false
    if (
      inferDeliveryLimitSource() === step.source &&
      (step.source === 'group' || isSearchStepLocation(step))
    ) {
      task.currentIndex = stepIndex
      step.status = 'running'
      step.prefetchRetryAt = undefined
      step.resumeNavigationAttempt = undefined
      setDeliveryLimitSourceOverride(step.source)
      saveDeliveryTask(task, task.id)
      const expectationReady = await ensureGroupExpectationStep(
        step,
        runToken,
        '投递池首次补充当前求职期望',
      )
      if (!canContinueDeliveryRun(runToken)) return false
      const ready =
        expectationReady &&
        (await waitForJobListReady(
          step.source,
          step.source === 'group' ? step.expectation?.id : undefined,
        ))
      if (!ready) {
        logBatchDiagnostic('投递池首次补充：当前步骤岗位为空或未就绪', {
          ...summarizeTask(task),
          stepIndex,
          step: getTaskStepLabel(step),
        })
        if (expectationReady && isCurrentJobListKnownEmpty()) {
          step.prefetchExhausted = true
          step.prefetchRetryAt = undefined
          step.status = 'done'
          saveDeliveryTask(task, task.id)
          return true
        }
      }
      return ready
    }

    const switchResult = await switchToSourceForPrefetch(task, runToken, step.source, detail, {
      acceptEmptyPage: true,
      targetStepIndex: stepIndex,
    })
    return switchResult === 'switched'
  }

  /**
   * 补池结果。
   *
   * `deferred` 表示本次翻页没有形成可确认的增长（例如临时加载失败或本轮页预算用尽）。
   * 它不能被翻译成 `exhausted`：来源游标仍然可以继续，且统一 FIFO 队列不能因此丢工作。
   */
  type PrefetchOutcome = 'finished' | 'grew' | 'deferred' | 'exhausted'

  async function prefetchCurrentSourceIfLowWater(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    source: DeliveryLimitSource,
    plan: ReturnType<typeof buildDeliveryBatchPlan>,
  ): Promise<PrefetchOutcome> {
    const poolSize = getDeliverableJobs(getConfiguredSourcePool(source)).length
    const lowWaterMark = getSupplyPolicy(task).lowWaterMark

    logBatchDiagnostic('混合投递池低水位补充', {
      ...summarizeTask(task),
      source,
      poolSize,
      lowWaterMark,
      plan,
      targetSize: getSourcePoolTargetSize(source),
    })
    const prepared = await prepareCurrentSourceForPrefetch(task, runToken, source)
    if (!prepared) return 'finished'
    const result = await prefetchCurrentSourcePool(task, source, runToken)
    // 有增长就继续处理；“未补满目标”不能与加载失败混为一谈。
    if (result.after > result.before) return 'grew'
    if (result.outcome === 'load-failed' || result.outcome === 'page-budget-reached') {
      logBatchDiagnostic('混合投递池低水位来源补充失败，继续处理现有岗位', {
        ...summarizeTask(task),
        source,
        result,
      })
    }
    if (result.outcome === 'load-failed' || result.outcome === 'page-budget-reached') {
      return 'deferred'
    }
    if (result.outcome === 'source-exhausted') {
      return 'exhausted'
    }
    return result.after > result.before ? 'grew' : 'deferred'
  }

  /** 池子未达目标容量时的补充，与低水位补充共用同一套执行步骤，只是不看低水位线。 */
  async function prefetchUnderfilledCurrentSource(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    source: DeliveryLimitSource,
  ): Promise<PrefetchOutcome> {
    const prepared = await prepareCurrentSourceForPrefetch(task, runToken, source)
    if (!prepared) return 'finished'
    const result = await prefetchCurrentSourcePool(task, source, runToken)
    if (result.after > result.before) return 'grew'
    if (result.outcome === 'load-failed') {
      logBatchDiagnostic('混合投递池来源补充失败，继续其他来源或已有岗位', {
        ...summarizeTask(task),
        source,
        prefetchResult: result,
      })
    }
    if (result.outcome === 'load-failed' || result.outcome === 'page-budget-reached') {
      return 'deferred'
    }
    if (result.outcome === 'source-exhausted') return 'exhausted'
    return result.after > result.before ? 'grew' : 'deferred'
  }

  async function prepareCurrentSourceForPrefetch(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    source: DeliveryLimitSource,
  ) {
    const currentStep = getCurrentTaskStep(task)
    const currentStepMatchesSource =
      currentStep?.source === source && (source !== 'search' || isSearchStepLocation(currentStep))
    const currentPageMatchesSource =
      inferDeliveryLimitSource() === source &&
      (source !== 'search' ||
        (currentStep?.source === 'search' && isSearchStepLocation(currentStep)))

    // A source is owned by its task step and its source-specific location. The
    // old fast path only looked at the number of steps for that source, so a
    // single group step was allowed to consume a stale search page.
    if (!currentStepMatchesSource || !currentPageMatchesSource) {
      const targetStepIndex = findNextTaskStepIndexBySource(task, source)
      if (targetStepIndex < 0) {
        logBatchDiagnostic('混合投递池补充跳过：目标来源没有可运行步骤', {
          ...summarizeTask(task),
          source,
          actualSource: inferDeliveryLimitSource(),
        })
        return false
      }
      const switchResult = await switchToSourceForPrefetch(
        task,
        runToken,
        source,
        {
          missingSources: [source],
          plan: buildDeliveryBatchPlan({
            batchSize: deliveryQueueBatchSize,
            weights: {
              group: getConfiguredSourceWeight('group'),
              search: getConfiguredSourceWeight('search'),
            },
          }),
          pools: {
            group: getDeliverableJobs(getConfiguredSourcePool('group')),
            search: getDeliverableJobs(getConfiguredSourcePool('search')),
          },
        },
        { targetStepIndex },
      )
      return switchResult === 'switched'
    }

    const sourceSteps = task.steps.filter(
      (step) => step.source === source && step.status !== 'done' && !step.prefetchExhausted,
    )
    if (sourceSteps.length <= 1) return true

    const nextIndex = findNextTaskStepIndexBySource(task, source)
    const nextStep = nextIndex >= 0 ? task.steps[nextIndex] : null
    if (nextStep == null || isSameTaskStep(currentStep, nextStep)) return true

    const previousListSignature = getCurrentJobListSignature()
    task.currentIndex = nextIndex
    nextStep.status = 'running'
    nextStep.resumeNavigationAttempt = undefined
    setDeliveryLimitSourceOverride(source)

    if (source === 'search') {
      prepareStepNavigation(task, nextStep)
      logBatchDiagnostic('混合投递池轮转搜索方向补充', {
        ...summarizeTask(task),
        fromDirection: currentStep?.searchDirection ?? null,
        nextDirection: nextStep.searchDirection ?? null,
        targetUrl: nextStep.url,
      })
      await flushRunState('混合投递池轮转搜索方向补充')
      if (!canContinueDeliveryRun(runToken)) return false
      const navigated = await navigateToStep(nextStep.url, '混合投递池轮转搜索方向补充', runToken)
      if (!navigated || !canContinueDeliveryRun(runToken)) return false
      const ready = await waitForSearchStepReadyAfterNavigation(
        nextStep,
        previousListSignature,
        '混合投递池轮转搜索方向补充',
      )
      if (ready) {
        nextStep.resumeNavigationAttempt = undefined
        saveDeliveryTask(task, task.id)
        touchDeliveryTaskHeartbeat(task)
      }
      return ready
    }

    saveDeliveryTask(task, task.id)
    touchDeliveryTaskHeartbeat(task)
    logBatchDiagnostic('混合投递池轮转求职期望补充', {
      ...summarizeTask(task),
      fromExpectation: currentStep?.expectation
        ? getExpectationLabel(currentStep.expectation)
        : null,
      nextExpectation: nextStep.expectation ? getExpectationLabel(nextStep.expectation) : null,
    })
    return ensureGroupExpectationStep(nextStep, runToken, '混合投递池轮转求职期望补充')
  }

  function getPrefetchTaskStep(task: DeliveryTask, source: DeliveryLimitSource) {
    const currentStep = getCurrentTaskStep(task)
    if (currentStep?.source === source) return currentStep
    const nextIndex = findNextTaskStepIndexBySource(task, source)
    return nextIndex >= 0 ? task.steps[nextIndex] : undefined
  }

  function getPrefetchPool(_task: DeliveryTask, source: DeliveryLimitSource) {
    // 期望和搜索词是同一来源下的抓取游标，不是独立投递池。
    // 补池水位必须按来源总池计算，否则第一个期望/搜索词会把自己的小目标填满，
    // 但整个来源仍远未达到配置比例，随后又被反复切换和重复计数。
    return getConfiguredSourcePool(source)
  }

  /** 今天各来源已处理的岗位数，补池据此决定先补哪个来源。 */
  function processedTodayBySource() {
    return {
      group: Math.max(0, Number(todayData.groupTotal) || 0),
      search: Math.max(0, Number(todayData.searchTotal) || 0),
    }
  }

  function getPrefetchTargetSize(_task: DeliveryTask, source: DeliveryLimitSource) {
    // 目标属于来源，不属于当前步骤。分页超额岗位全部保留，达到目标后才停止翻页。
    return getSourcePoolTargetSize(source)
  }

  function getSourcePoolTargetSize(source: DeliveryLimitSource) {
    return buildDeliveryBatchPlan({
      batchSize: getSupplyPolicy().targetSize,
      weights: {
        group: getConfiguredSourceWeight('group'),
        search: getConfiguredSourceWeight('search'),
      },
    })[source]
  }

  function getSourcePoolLowWaterMark(source: DeliveryLimitSource) {
    return Math.min(getSupplyPolicy().lowWaterMark, getSourcePoolTargetSize(source))
  }

  async function prefetchCurrentSourcePool(
    task: DeliveryTask,
    source: DeliveryLimitSource,
    runToken: DeliveryRunToken,
  ) {
    setDeliveryLimitSourceOverride(source)
    reportDeliveryAcquire(`补充投递池 · ${sourceLabelMap[source]}`)
    const currentStep = getCurrentTaskStep(task)
    const groupTargetId = source === 'group' ? currentStep?.expectation?.id : undefined
    const before = getDeliverableJobs(getPrefetchPool(task, source)).length
    const targetSize = Math.max(getPrefetchTargetSize(task, source), before + 1)
    const initialCaptured = captureCurrentPageToDeliveryPool(source, groupTargetId)
    if (currentStep != null) {
      currentStep.pagesDone = Math.max(currentStep.pagesDone, Number(page.value.page) || 1)
      saveDeliveryTask(task, task.id)
    }
    logBatchDiagnostic('混合投递池补充当前来源', {
      source,
      expectId: getCurrentTaskStep(task)?.expectation?.id ?? null,
      before,
      captured: initialCaptured,
      lowWaterMark: getSourcePoolLowWaterMark(source),
      targetSize,
      maxPages: sourcePoolPrefetchMaxPages,
      page: Number(page.value.page) || null,
    })

    let loadedPages = 0
    let capturedTotal = initialCaptured
    let outcome:
      | 'target-reached'
      | 'work-available'
      | 'source-exhausted'
      | 'page-budget-reached'
      | 'load-failed'
      | 'stopped' = 'target-reached'
    if (isCurrentJobListKnownEmpty()) {
      outcome = 'source-exhausted'
    }
    while (
      outcome === 'target-reached' &&
      loadedPages < sourcePoolPrefetchMaxPages &&
      getDeliverableJobs(getPrefetchPool(task, source)).length < targetSize
    ) {
      const beforePageSnapshot = getCurrentJobListSnapshot()
      const beforePoolSize = getDeliverableJobs(getPrefetchPool(task, source)).length
      const refillStartedAt = Date.now()
      // 已在岗位等待中走过的时间直接抵扣，不重新抽取一整段翻页等待。
      const readyAt =
        supplyRefillSchedule.getReadyAt(task.id) ??
        supplyRefillSchedule.schedule(
          task.id,
          sampleHumanDelayMs(builtInDeliveryPageNextTypicalSeconds * 1000, {
            p90Ms: builtInDeliveryPageNextP90Seconds * 1000,
            minMs: 8000,
            maxMs: 4 * 60_000,
          }),
        )
      const pageNextWaitMs = Math.max(0, readyAt - Date.now())
      logPaginationDiagnostic('混合投递池准备抓取下一页', {
        source,
        loadedPages,
        poolSize: beforePoolSize,
        targetSize,
        page: Number(page.value.page) || null,
        firstJobId: beforePageSnapshot.jobIds[0] ?? '',
        waitSeconds: Math.round(pageNextWaitMs / 1000),
      })
      reportDeliveryWait('翻页前等待', pageNextWaitMs)
      await waitForDeliveryDelay(pageNextWaitMs / 1000)
      supplyRefillSchedule.clear(task.id)
      if (!canContinueDeliveryRun(runToken)) {
        outcome = 'stopped'
        break
      }
      const acquired = await acquireBossAction('pageNext', {
        shouldAbort: () => common.deliverStop,
        onWait: (waitMs) => logPaginationDiagnostic('翻页被闸门限速', { waitMs }),
      })
      if (!acquired || !canContinueDeliveryRun(runToken)) {
        outcome = 'stopped'
        break
      }
      if (!next()) {
        outcome = 'source-exhausted'
        logBatchDiagnostic('混合投递池补充停止：没有下一页', {
          source,
          loadedPages,
          poolSize: getDeliverableJobs(getPrefetchPool(task, source)).length,
        })
        break
      }
      await refreshBossRuntimeBinding('混合投递池抓取下一页')
      const pageResult = await waitForSourcePoolGrowth(
        task,
        source,
        beforePoolSize,
        beforePageSnapshot,
        groupTargetId,
      )
      if (!pageResult) {
        outcome = 'load-failed'
        logBatchDiagnostic('混合投递池补充停止：下一页加载失败', {
          source,
          loadedPages,
          poolSize: getDeliverableJobs(getPrefetchPool(task, source)).length,
        })
        break
      }
      capturedTotal += pageResult.queueCapturedCount
      loadedPages += 1
      refillDurations.push(Date.now() - refillStartedAt)
      refillDurations = refillDurations.slice(-20)
      if (currentStep != null) {
        currentStep.pagesDone = Math.max(currentStep.pagesDone + 1, Number(page.value.page) || 0)
        saveDeliveryTask(task, task.id)
      }
      // 不为补满目标再拦住已有岗位；空池才在预算内继续跨过重复页。
      if (getDeliverableJobs(getPrefetchPool(task, source)).length > 0) {
        outcome = 'work-available'
        break
      }
    }
    const after = getDeliverableJobs(getPrefetchPool(task, source)).length
    if (
      outcome === 'target-reached' &&
      after < targetSize &&
      loadedPages >= sourcePoolPrefetchMaxPages
    ) {
      outcome = 'page-budget-reached'
    }

    logBatchDiagnostic('混合投递池当前来源补充完成', {
      source,
      before,
      after,
      loadedPages,
      captured: capturedTotal,
      deliverableAdded: Math.max(0, after - before),
      outcome,
      targetSize,
    })
    return {
      after,
      before,
      loadedPages,
      outcome,
    }
  }

  function getCurrentJobListSnapshot(): JobListSnapshot {
    return {
      page: Number(page.value.page) || 0,
      listRevision: Number(jobList.listRevision) || 0,
      jobIds: jobList._list.value.map((item) => item.encryptJobId).filter(Boolean),
    }
  }

  async function waitForSourcePoolGrowth(
    task: DeliveryTask,
    source: DeliveryLimitSource,
    beforePoolSize: number,
    beforePageSnapshot: JobListSnapshot,
    groupTargetId?: string,
  ) {
    const startedAt = Date.now()
    const deadline = startedAt + sourcePoolPrefetchPageTimeoutMs
    let nextRuntimeRefreshAt = startedAt + builtInDeliveryPageRuntimeRefreshIntervalMs
    logPaginationDiagnostic('等待混合投递池下一页加载', {
      source,
      beforePoolSize,
      previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
      timeoutMs: sourcePoolPrefetchPageTimeoutMs,
    })
    while (Date.now() < deadline) {
      if (common.deliverStop) return false
      let poolSize = getDeliverableJobs(getPrefetchPool(task, source)).length
      const currentPageSnapshot = getCurrentJobListSnapshot()
      if (poolSize > beforePoolSize) {
        logPaginationDiagnostic('混合投递池下一页已进入投递池', {
          source,
          beforePoolSize,
          poolSize,
          previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
          currentFirstJobId: currentPageSnapshot.jobIds[0] ?? '',
          waitedMs: Date.now() - startedAt,
          timeoutMs: sourcePoolPrefetchPageTimeoutMs,
        })
        return {
          queueCapturedCount: Math.max(0, poolSize - beforePoolSize),
        }
      }
      const pageDelta = diffJobListSnapshot(beforePageSnapshot, currentPageSnapshot)
      if (pageDelta.responded) {
        const queueCapturedCount = captureCurrentPageToDeliveryPool(source, groupTargetId)
        poolSize = getDeliverableJobs(getPrefetchPool(task, source)).length
        const deliverablePoolAdded = Math.max(0, poolSize - beforePoolSize)
        const pageNewJobCount = pageDelta.addedJobIds.length
        if (poolSize > beforePoolSize) {
          logPaginationDiagnostic('混合投递池下一页已进入投递池', {
            source,
            beforePoolSize,
            poolSize,
            previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
            currentFirstJobId: currentPageSnapshot.jobIds[0] ?? '',
            pageNewJobCount,
            queueCapturedCount,
            deliverablePoolAdded,
            waitedMs: Date.now() - startedAt,
            timeoutMs: sourcePoolPrefetchPageTimeoutMs,
          })
          return { queueCapturedCount }
        }
        logPaginationDiagnostic('混合投递池页面已响应，投递池净新增为 0', {
          source,
          beforePoolSize,
          poolSize,
          previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
          currentFirstJobId: currentPageSnapshot.jobIds[0] ?? '',
          pageNewJobCount,
          queueCapturedCount,
          deliverablePoolAdded,
          duplicateOrIneligibleCount: Math.max(0, pageNewJobCount - deliverablePoolAdded),
          waitedMs: Date.now() - startedAt,
          timeoutMs: sourcePoolPrefetchPageTimeoutMs,
        })
        return { queueCapturedCount }
      }
      if (Date.now() >= nextRuntimeRefreshAt) {
        await refreshBossRuntimeBinding('等待混合投递池下一页加载')
        nextRuntimeRefreshAt = Date.now() + builtInDeliveryPageRuntimeRefreshIntervalMs
      }
      await waitForDeliveryDelay(0.5)
    }
    logPaginationDiagnostic('混合投递池等待下一页超时', {
      source,
      beforePoolSize,
      poolSize: getDeliverableJobs(getPrefetchPool(task, source)).length,
      previousFirstJobId: beforePageSnapshot.jobIds[0] ?? '',
      currentFirstJobId: jobList._list.value[0]?.encryptJobId ?? '',
      waitedMs: Date.now() - startedAt,
      timeoutMs: sourcePoolPrefetchPageTimeoutMs,
    })
    return null
  }

  async function switchToSourceForPrefetch(
    task: DeliveryTask,
    runToken: DeliveryRunToken,
    source: DeliveryLimitSource,
    detail: {
      missingSources: DeliveryLimitSource[]
      plan: ReturnType<typeof buildDeliveryBatchPlan>
      pools: {
        group: MyJobListData[]
        search: MyJobListData[]
      }
    },
    options: {
      acceptEmptyPage?: boolean
      targetStepIndex?: number
    } = {},
  ) {
    const requestedStep =
      options.targetStepIndex == null ? null : task.steps[options.targetStepIndex]
    const nextIndex =
      requestedStep?.source === source && requestedStep.status !== 'done'
        ? options.targetStepIndex!
        : findNextTaskStepIndexBySource(task, source)
    const nextStep = nextIndex >= 0 ? task.steps[nextIndex] : null
    if (nextStep == null) {
      logBatchDiagnostic('混合投递池补充跳过：没有可用目标来源步骤', {
        ...summarizeTask(task),
        targetSource: source,
        missingSources: detail.missingSources,
      })
      return 'skipped' as const
    }

    const previousListSignature = getCurrentJobListSignature()
    task.currentIndex = nextIndex
    nextStep.status = 'running'
    nextStep.prefetchRetryAt = undefined
    prepareStepNavigation(task, nextStep)
    logBatchDiagnostic('混合投递池切换来源补充', {
      ...summarizeTask(task),
      targetSource: source,
      targetUrl: nextStep.url,
      missingSources: detail.missingSources,
      plan: detail.plan,
      pools: summarizePools(detail.pools),
      nextAction: '站内路由切到缺失来源，一次补充多页投递池岗位',
    })
    await flushRunState('混合投递池切换来源补充')
    if (!canContinueDeliveryRun(runToken)) return 'stopped' as const
    jobList.setDeliveryPoolCaptureEnabled(false)
    const targetPageAlreadyVisible =
      inferDeliveryLimitSource() === source &&
      (source !== 'search' || isSearchStepLocation(nextStep))
    const navigated = targetPageAlreadyVisible
      ? true
      : await navigateToStep(nextStep.url, '混合投递池切换来源补充', runToken)
    if (!canContinueDeliveryRun(runToken)) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      return 'stopped' as const
    }
    if (!navigated) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      deferAcquisitionStepForRetry(task, nextStep, '投递池补充切换来源失败')
      return 'skipped' as const
    }
    setDeliveryLimitSourceOverride(source)
    const expectationReady = await ensureGroupExpectationStep(
      nextStep,
      runToken,
      '混合投递池切换求职期望补充',
    )
    if (!canContinueDeliveryRun(runToken) || !expectationReady) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      saveDeliveryTask(task, task.id)
      if (!canContinueDeliveryRun(runToken)) return 'stopped' as const
      logBatchDiagnostic('投递池补充：求职期望当前页为空或未就绪', {
        ...summarizeTask(task),
        targetSource: source,
        targetStepIndex: nextIndex,
      })
      deferAcquisitionStepForRetry(task, nextStep, '求职期望岗位列表未就绪')
      return 'skipped' as const
    }
    const ready =
      targetPageAlreadyVisible && jobList._list.value.length > 0
        ? true
        : nextStep.source === 'search'
          ? await waitForSearchStepReadyAfterNavigation(
              nextStep,
              previousListSignature,
              '混合投递池切换来源补充',
            )
          : await waitForSourceReadyAfterNavigation(
              source,
              '混合投递池切换来源补充',
              previousListSignature,
            )
    jobList.setDeliveryPoolCaptureEnabled(true)
    if (!canContinueDeliveryRun(runToken)) return 'stopped' as const
    if (!ready) {
      saveDeliveryTask(task, task.id)
      logBatchDiagnostic('投递池补充：目标来源当前页为空', {
        ...summarizeTask(task),
        targetSource: source,
        targetStepIndex: nextIndex,
      })
      deferAcquisitionStepForRetry(task, nextStep, '目标来源岗位列表未就绪')
      return 'skipped' as const
    }
    nextStep.resumeNavigationAttempt = undefined
    nextStep.prefetchRetryAt = undefined
    saveDeliveryTask(task, task.id)
    return 'switched' as const
  }

  function finalizeDrainedPrefetchSteps(
    task: DeliveryTask,
    pools: Record<DeliveryLimitSource, MyJobListData[]>,
  ) {
    let changed = false
    for (const step of task.steps) {
      if (!step.prefetchExhausted || pools[step.source].length > 0) continue
      if (step.status !== 'done') {
        step.status = 'done'
        changed = true
      }
    }

    const currentStep = getCurrentTaskStep(task)
    if (
      currentStep?.status === 'done' &&
      currentStep.prefetchExhausted &&
      pools[currentStep.source].length === 0
    ) {
      const nextIndex = task.steps.findIndex((step) => step.status !== 'done')
      if (nextIndex !== task.currentIndex) {
        task.currentIndex = nextIndex
        changed = true
      }
    }
    return changed
  }

  async function waitForSourceReadyAfterNavigation(
    source: DeliveryLimitSource,
    reason: string,
    previousListSignature = '',
  ) {
    const startedAt = Date.now()
    const deadline = startedAt + resumeNavigationPendingTimeoutMs
    while (Date.now() < deadline) {
      if (common.deliverStop) return false
      const actualSource = inferDeliveryLimitSource()
      if (actualSource === source) {
        await refreshBossRuntimeBinding(`${reason}后等待目标来源`)
        const listLength = jobList._list.value.length
        const currentListSignature = getCurrentJobListSignature()
        const poolSize = getDeliverableJobs(getConfiguredSourcePool(source)).length
        if (
          listLength > 0 &&
          currentListSignature &&
          (!previousListSignature || currentListSignature !== previousListSignature || poolSize > 0)
        ) {
          captureCurrentPageToDeliveryPool(source)
          logBatchDiagnostic('来源切换后目标来源已就绪', {
            reason,
            source,
            listLength,
            poolSize,
            waitedMs: Date.now() - startedAt,
            timeoutMs: resumeNavigationPendingTimeoutMs,
          })
          return true
        }
        if (isCurrentJobListKnownEmpty()) {
          logBatchDiagnostic('来源切换后目标来源为空', {
            reason,
            source,
            waitedMs: Date.now() - startedAt,
          })
          return true
        }
      }
      await waitForDeliveryDelay(0.5)
    }
    logBatchDiagnostic('来源切换后等待目标来源超时', {
      reason,
      source,
      actualSource: inferDeliveryLimitSource(),
      poolSize: getDeliverableJobs(getConfiguredSourcePool(source)).length,
      waitedMs: Date.now() - startedAt,
      timeoutMs: resumeNavigationPendingTimeoutMs,
    })
    return false
  }

  function getCurrentJobListSignature() {
    return jobList._list.value
      .slice(0, 8)
      .map((item) => getDeliveryJobKey(item))
      .join('|')
  }

  function getCurrentSearchPoolSize() {
    return getDeliverableJobs(getConfiguredSourcePool('search')).length
  }

  async function waitForSearchStepReadyAfterNavigation(
    step: DeliveryTask['steps'][number],
    previousListSignature: string,
    reason: string,
  ) {
    const startedAt = Date.now()
    const deadline = startedAt + resumeNavigationPendingTimeoutMs
    let triggeredRuntimeVue: unknown
    let searchTriggered = false
    let triggerRevision = Number(jobList.listRevision) || 0
    while (Date.now() < deadline) {
      if (common.deliverStop) return false
      if (isSearchStepLocation(step)) {
        const bound = await refreshBossRuntimeBinding(`${reason}：读取搜索方向岗位`)
        if (!bound) return false
        const runtimeVue = document.querySelector<any>(
          '#wrap .page-job-wrapper,.job-recommend-main,.page-jobs-main',
        )?.__vue__
        const runtimeKey = runtimeVue ?? 'current-runtime'
        if (!searchTriggered || runtimeKey !== triggeredRuntimeVue) {
          const reload = pager.reload
          if (typeof reload !== 'function') {
            logBatchDiagnostic('搜索方向岗位加载失败：搜索动作不可用', {
              reason,
              direction: step.searchDirection ?? null,
            })
            return false
          }
          triggerRevision = Number(jobList.listRevision) || 0
          try {
            await Promise.resolve(reload(1))
            triggeredRuntimeVue = runtimeKey
            searchTriggered = true
            logBatchDiagnostic('已执行目标搜索方向查询', {
              reason,
              direction: step.searchDirection ?? null,
              targetUrl: step.url,
            })
          } catch (error) {
            logBatchDiagnostic('搜索方向岗位加载失败：执行搜索动作失败', {
              reason,
              direction: step.searchDirection ?? null,
              error: error instanceof Error ? error.message : String(error),
            })
            return false
          }
        }
        const currentSignature = getCurrentJobListSignature()
        const listUpdatedAfterSearch =
          (Number(jobList.listRevision) || 0) > triggerRevision ||
          (currentSignature.length > 0 && currentSignature !== previousListSignature)
        if (currentSignature && searchTriggered && listUpdatedAfterSearch) {
          captureCurrentPageToDeliveryPool('search')
          logBatchDiagnostic('搜索方向岗位列表已就绪', {
            reason,
            direction: step.searchDirection ?? null,
            listLength: jobList._list.value.length,
            waitedMs: Date.now() - startedAt,
          })
          logBatchDiagnostic('来源切换后目标来源已就绪', {
            reason,
            source: 'search',
            direction: step.searchDirection ?? null,
            poolSize: getDeliverableJobs(getConfiguredSourcePool('search')).length,
            waitedMs: Date.now() - startedAt,
            timeoutMs: resumeNavigationPendingTimeoutMs,
          })
          return true
        }
        if (searchTriggered && listUpdatedAfterSearch && isCurrentJobListKnownEmpty()) {
          logBatchDiagnostic('搜索方向岗位列表为空', {
            reason,
            direction: step.searchDirection ?? null,
            waitedMs: Date.now() - startedAt,
          })
          return true
        }
      }
      await waitForDeliveryDelay(0.5)
    }
    logBatchDiagnostic('搜索方向岗位列表等待超时', {
      reason,
      direction: step.searchDirection ?? null,
      targetUrl: step.url,
      listLength: jobList._list.value.length,
      waitedMs: Date.now() - startedAt,
    })
    return false
  }

  function markAcquisitionStepUnavailable(
    task: DeliveryTask,
    step: DeliveryTask['steps'][number],
    reason: string,
  ) {
    deferAcquisitionStepForRetry(task, step, reason)
  }

  function deferAcquisitionStepForRetry(
    task: DeliveryTask,
    step: DeliveryTask['steps'][number],
    reason: string,
  ) {
    step.prefetchExhausted = false
    step.prefetchRetryAt = Date.now() + 60_000
    step.status = 'waiting'
    step.resumeNavigationAttempt = undefined
    saveDeliveryTask(task, task.id)
    logBatchDiagnostic('当前取岗步骤暂时不可用，保留并稍后自动重试', {
      ...summarizeTask(task),
      step: getTaskStepLabel(step),
      source: step.source,
      reason,
      retryAt: step.prefetchRetryAt,
    })
  }

  async function waitForDeferredAcquisitionSteps(task: DeliveryTask, reason: string) {
    const retryAt = getNextTaskStepRetryAt(task)
    if (retryAt == null) return false
    task.retryAt = retryAt
    await saveAndCheckpointDeliveryTask(task, '来源重试检查点写入失败')
    scheduleDeliveryResumeAt(retryAt)
    logBatchDiagnostic('所有可用取岗步骤暂未到重试时间，任务保持运行', {
      ...summarizeTask(task),
      reason,
      retryAt,
      waitMs: Math.max(0, retryAt - Date.now()),
    })
    return true
  }

  async function finishCurrentStep(task: DeliveryTask, runToken: DeliveryRunToken) {
    const previousStep = getCurrentTaskStep(task)
    if (previousStep?.prefetchRetryAt == null) markCurrentStepDone(task)
    const nextStep = getNextRunnableStep(task)
    if (nextStep == null) {
      if (await waitForDeferredAcquisitionSteps(task, '当前步骤完成，其他来源仍在重试窗口内')) {
        return true
      }
      logBatchDiagnostic('当前取岗轮次完成：准备下一轮', summarizeTask(task))
      await flushRunState()
      if (!canContinueDeliveryRun(runToken)) return true
      // 只有换轮成功才继续本轮循环；'waiting' 与 'stopped' 都退出，由各自路径负责后续。
      return (await restartAcquisitionCycle(task, runToken)) !== 'continue'
    }
    task.currentIndex = task.steps.indexOf(nextStep)
    nextStep.status = 'running'
    if (
      nextStep.source === previousStep?.source &&
      isSameNavigationLocation(location.href, nextStep.url)
    ) {
      nextStep.resumeNavigationAttempt = undefined
      setDeliveryLimitSourceOverride(nextStep.source)
      saveDeliveryTask(task, task.id)
      touchDeliveryTaskHeartbeat(task)
      const ready = await ensureGroupExpectationStep(nextStep, runToken, '切换到下一求职期望')
      if (!ready) {
        logBatchDiagnostic('当前来源完成：下一求职期望不可用', {
          ...summarizeTask(task),
          expectation: nextStep.expectation ? getExpectationLabel(nextStep.expectation) : null,
        })
        markAcquisitionStepUnavailable(task, nextStep, '下一求职期望岗位列表不可用')
        return await finishCurrentStep(task, runToken)
      }
      return false
    }
    prepareStepNavigation(task, nextStep)
    logBatchDiagnostic('当前来源完成：切换到下一步', {
      ...summarizeTask(task),
      nextSource: nextStep.source,
      nextUrl: nextStep.url,
    })
    AgentMessage.info(`切换到${getTaskStepLabel(nextStep)}继续投递`)
    await waitForDeliveryDelay(1)
    if (!canContinueDeliveryRun(runToken)) return true
    await flushRunState('切换来源')
    if (!canContinueDeliveryRun(runToken)) return true
    jobList.setDeliveryPoolCaptureEnabled(false)
    const navigated = await navigateToStep(nextStep.url, '当前来源完成切换下一来源', runToken)
    if (!navigated) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      markAcquisitionStepUnavailable(task, nextStep, '当前来源完成后切换下一来源失败')
      return await finishCurrentStep(task, runToken)
    }
    return true
  }

  async function rotateToNextPool(task: DeliveryTask, runToken: DeliveryRunToken) {
    const currentStep = getCurrentTaskStep(task)
    const currentSource = currentStep?.source
    const previousListSignature = getCurrentJobListSignature()
    let nextStep = rotateToNextTaskStep(task)
    if (nextStep != null && !isTaskStepRunnable(nextStep)) {
      const runnableStepIndex = findNextRunnableTaskStepIndex(task)
      if (runnableStepIndex < 0) {
        await waitForDeferredAcquisitionSteps(task, '轮转后的来源步骤仍在重试窗口内')
        return true
      }
      task.currentIndex = runnableStepIndex
      nextStep = task.steps[runnableStepIndex]
      saveDeliveryTask(task, task.id)
    }
    if (nextStep == null) {
      logBatchDiagnostic('轮转下一来源结束：准备下一轮取岗', summarizeTask(task))
      await flushRunState()
      return !(await restartAcquisitionCycle(task, runToken))
    }
    if (isSameTaskStep(nextStep, currentStep)) {
      saveDeliveryTask(task, task.id)
      logBatchDiagnostic('当前来源继续下一页', {
        ...summarizeTask(task),
        source: nextStep.source,
        pagesDone: nextStep.pagesDone,
      })
      return false
    }
    if (
      nextStep.source === currentSource &&
      isSameNavigationLocation(location.href, nextStep.url)
    ) {
      nextStep.status = 'running'
      nextStep.resumeNavigationAttempt = undefined
      setDeliveryLimitSourceOverride(nextStep.source)
      saveDeliveryTask(task, task.id)
      touchDeliveryTaskHeartbeat(task)
      logBatchDiagnostic('轮转到下一求职期望', {
        ...summarizeTask(task),
        fromExpectation: currentStep?.expectation
          ? getExpectationLabel(currentStep.expectation)
          : null,
        nextExpectation: nextStep.expectation ? getExpectationLabel(nextStep.expectation) : null,
      })
      const ready = await ensureGroupExpectationStep(nextStep, runToken, '轮转到下一求职期望')
      if (!ready) {
        markAcquisitionStepUnavailable(task, nextStep, '轮转到下一求职期望失败')
        return await finishCurrentStep(task, runToken)
      }
      saveDeliveryTask(task, task.id)
      return false
    }
    logBatchDiagnostic('轮转到下一来源', {
      ...summarizeTask(task),
      fromSource: currentSource,
      nextSource: nextStep.source,
      nextUrl: nextStep.url,
    })
    prepareStepNavigation(task, nextStep)
    AgentMessage.info(`切换到${getTaskStepLabel(nextStep)}继续投递`)
    await waitForDeliveryDelay(1)
    if (!canContinueDeliveryRun(runToken)) return true
    await flushRunState('轮转到下一来源')
    if (!canContinueDeliveryRun(runToken)) return true
    jobList.setDeliveryPoolCaptureEnabled(false)
    const navigated = await navigateToStep(nextStep.url, '轮转到下一来源', runToken)
    if (!canContinueDeliveryRun(runToken)) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      return true
    }
    if (!navigated) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      markAcquisitionStepUnavailable(task, nextStep, '轮转到下一来源失败')
      return await finishCurrentStep(task, runToken)
    }
    setDeliveryLimitSourceOverride(nextStep.source)
    const expectationReady = await ensureGroupExpectationStep(nextStep, runToken, '轮转到下一来源')
    if (!canContinueDeliveryRun(runToken)) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      return true
    }
    if (!expectationReady) {
      jobList.setDeliveryPoolCaptureEnabled(true)
      markAcquisitionStepUnavailable(task, nextStep, '轮转后求职期望岗位列表不可用')
      return await finishCurrentStep(task, runToken)
    }
    const ready =
      nextStep.source === 'search'
        ? await waitForSearchStepReadyAfterNavigation(
            nextStep,
            previousListSignature,
            '轮转到下一搜索方向',
          )
        : await waitForSourceReadyAfterNavigation(
            nextStep.source,
            '轮转到下一来源',
            previousListSignature,
          )
    jobList.setDeliveryPoolCaptureEnabled(true)
    if (!canContinueDeliveryRun(runToken)) return true
    if (!ready) {
      markAcquisitionStepUnavailable(task, nextStep, '轮转后目标来源岗位列表未就绪')
      return await finishCurrentStep(task, runToken)
    }
    nextStep.resumeNavigationAttempt = undefined
    saveDeliveryTask(task, task.id)
    return false
  }

  function getNextRunnableStep(task: DeliveryTask) {
    const index = findNextRunnableTaskStepIndex(task)
    return index >= 0 ? task.steps[index] : null
  }

  async function jumpToTaskPage(targetPage: number, runToken: DeliveryRunToken) {
    let currentPage = Number(page.value.page) || 1
    while (currentPage < targetPage) {
      const beforePageSnapshot = getCurrentJobListSnapshot()
      const beforePageFirstJobId = beforePageSnapshot.jobIds[0] ?? ''
      const pageNextWaitMs = sampleHumanDelayMs(builtInDeliveryPageNextTypicalSeconds * 1000, {
        p90Ms: builtInDeliveryPageNextP90Seconds * 1000,
        minMs: 8000,
        maxMs: 4 * 60_000,
      })
      logPaginationDiagnostic('翻页前等待下一页触发', {
        currentPage,
        targetPage,
        page: Number(page.value.page) || null,
        listLength: jobList._list.value.length,
        firstJobId: beforePageFirstJobId,
        waitSeconds: Math.round(pageNextWaitMs / 1000),
      })
      reportDeliveryWait('翻页前等待', pageNextWaitMs)
      await waitForDeliveryDelay(pageNextWaitMs / 1000)
      if (!canContinueDeliveryRun(runToken)) return false
      logPaginationDiagnostic('准备触发下一页', {
        currentPage,
        targetPage,
        page: Number(page.value.page) || null,
        listLength: jobList._list.value.length,
        firstJobId: beforePageFirstJobId,
      })
      const acquired = await acquireBossAction('pageNext', {
        shouldAbort: () => common.deliverStop,
        onWait: (waitMs) => logPaginationDiagnostic('翻页被闸门限速', { waitMs }),
      })
      if (!acquired || !canContinueDeliveryRun(runToken)) return false
      if (!next()) return false
      logPaginationDiagnostic('等待下一页岗位列表加载', {
        currentPage,
        targetPage,
        page: Number(page.value.page) || null,
        previousFirstJobId: beforePageFirstJobId,
        listLength: jobList._list.value.length,
        timeoutMs: builtInDeliveryPageLoadTimeoutMs,
      })
      await refreshBossRuntimeBinding('触发下一页后')
      const changed = await waitForJobListChanged(beforePageSnapshot)
      if (!changed) return false
      currentPage = Math.max(currentPage + 1, Number(page.value.page) || currentPage)
    }
    return true
  }

  function logPaginationDiagnostic(message: string, detail: Record<string, unknown>) {
    // 翻页细节只在诊断模式下记录。
    log.debug(
      '分页诊断',
      `${message}\n${JSON.stringify({
        ...detail,
        runtimeInstanceId: deliveryRuntimeInstanceId,
        url: location.href,
      })}`,
    )
  }

  async function navigateToStep(stepUrl: string, reason: string, runToken: DeliveryRunToken) {
    // 旧任务的步骤地址可能已经带着 `_security_check`，导航前统一去掉，免得自己走回「校验页」。
    const url = withoutBossSecurityCheckParam(stepUrl)
    if (isSameNavigationLocation(location.href, url)) return true
    // 换来源、换搜索方向都会让 BOSS 重新加载一整页数据，代价不比翻页小，所以同样要过闸门。
    // 这一类原本只在闸门里定义了限额、没有任何调用点——那是看起来有覆盖、其实没有。
    const acquired = await acquireBossAction('navigate', {
      shouldAbort: () => common.deliverStop,
      onWait: (waitMs) => logBatchDiagnostic('来源切换被闸门限速', { waitMs, reason, url }),
    })
    if (!acquired || !canContinueDeliveryRun(runToken)) return false
    const target = new URL(url, location.origin)
    const route = `${target.pathname}${target.search}${target.hash}`
    try {
      const rootVue = await getRootVue(runToken.abort.signal)
      if (!canContinueDeliveryRun(runToken)) return false
      const push = rootVue?.$router?.push
      if (typeof push !== 'function') {
        throw new Error('BOSS SPA router unavailable')
      }
      logBatchDiagnostic('来源切换使用站内路由', {
        reason,
        targetUrl: url,
        route,
      })
      await push.call(rootVue.$router, route)
      if (!canContinueDeliveryRun(runToken)) return false
      return true
    } catch (error) {
      if (!canContinueDeliveryRun(runToken)) return false
      logBatchDiagnostic('来源切换失败：未执行整页刷新', {
        reason,
        targetUrl: url,
        route,
        error: error instanceof Error ? error.message : String(error),
      })
      logger.error('来源切换失败，已阻止整页刷新', error)
      return false
    }
  }

  return {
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
  }
}
