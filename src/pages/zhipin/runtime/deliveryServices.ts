import { useCommon } from '@/composables/useCommon'
import { useStatistics } from '@/composables/useStatistics'
import { getDeliveryLifecycle } from '@/delivery/lifecycle'
import { useConf } from '@/stores/conf'
import { jobList } from '@/stores/jobs'
import { useLog } from '@/stores/log'
import { useUser } from '@/stores/user'

import { useDeliver } from '../hooks/useDeliver'
import { usePager } from '../hooks/usePager'
import { DAILY_DELIVERY_LIMIT, type DeliveryLimitSource } from '../utils/deliveryLimit'
import { getCurrentTaskStep, type DeliveryTask } from '../utils/deliveryTask'
import { getExpectationLabel } from '../utils/jobExpectations'

export function formatDuration(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  return minutes < 60
    ? `${minutes} 分 ${seconds % 60} 秒`
    : `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`
}

export type DeliveryServices = ReturnType<typeof useDeliveryServices>
export function useDeliveryServices() {
  const conf = useConf()
  const common = useCommon()
  const deliver = useDeliver()
  const log = useLog()
  const pager = usePager()
  const { initPager, next, page } = pager
  const statistics = useStatistics()
  const user = useUser()
  const { todayData } = statistics
  const deliveryReconnectRetryMs = 5_000
  const dailyDeliveryLimit = DAILY_DELIVERY_LIMIT
  const sourceLabelMap: Record<DeliveryLimitSource, string> = {
    group: '求职期望',
    search: '搜索',
  }
  const deliveryRuntimeInstanceId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const lifecycle = getDeliveryLifecycle(common)
  const controlCommand = lifecycle.command
  const activeRun = lifecycle.run
  function summarizeTask(task: DeliveryTask) {
    const currentStep = getCurrentTaskStep(task)
    return {
      taskId: task.id,
      currentIndex: task.currentIndex,
      stepCount: task.steps.length,
      completedStepCount: task.steps.filter((step) => step.status === 'done').length,
      startedAt: task.startedAt,
      page: Number(page.value.page) || null,
      listLength: jobList._list.value.length,
      success: todayData.success,
      total: todayData.total,
      runtimeHeartbeat: task.runtimeHeartbeat,
      poolWarmup: task.poolWarmup,
      activeBatch: task.activeBatch
        ? {
            id: task.activeBatch.id,
            startedAt: task.activeBatch.startedAt,
            size: task.activeBatch.items.length,
          }
        : null,
      currentStep: currentStep
        ? {
            source: currentStep.source,
            expectId: currentStep.expectation?.id ?? null,
            expectation: currentStep.expectation
              ? getExpectationLabel(currentStep.expectation)
              : null,
            searchDirection: currentStep.searchDirection ?? null,
            status: currentStep.status,
            pagesDone: currentStep.pagesDone,
          }
        : null,
    }
  }

  /**
   * 运行日志里只出现用户需要知道的事：任务的开始、暂停、停止和原因，补池结果，以及出错、
   * 降级、等待重试这类问题。其余是实现细节，只在诊断模式下记录。
   */
  const runEventMessages = new Set([
    '创建投递任务',
    '用户暂停投递',
    '用户继续投递',
    '用户手动停止投递',
    '投递任务退出',
    '投递运行周期摘要',
    '开始投递被拦截：没有可用岗位来源',
    '开始投递被拦截：求职期望读取失败',
    '开始投递被拦截：今日额度已完成',
    '创建投递任务失败：运行配置读取失败',
    '创建投递任务失败：持久任务已变化',
    '创建投递任务失败：后台任务登记失败',
    '创建投递任务等待：后台连接暂时中断，保留本地检查点',
    '投递任务异常退出',
    '投递任务运行时通信异常：保留任务等待重连',
    '投递任务等待：后台连接暂时中断',
    '投递任务等待：其他标签页正在执行',
    '建联前未能确认执行权，保留岗位等待恢复',
    '投递任务停止：运行心跳已失去任务所有权',
    '投递任务停止：运行心跳写入失败',
    '投递任务停止：后台运行态登记失败',
    '投递任务停止：今日额度已完成',
    '投递运行时检查失败：执行端等待重连',
    '恢复投递任务失败：投递任务没有任何执行步骤',
    '恢复投递任务停止：目标来源跳转后仍不匹配',
    '恢复投递任务停止：求职期望岗位列表不可用',
    '恢复投递任务停止：今日额度已完成',
    '恢复投递任务停止：主动恢复标记未到目标页',
    '继续投递失败：后台检查点无效',
    '继续投递未被接受',
    '暂停投递未被接受',
    '触发频率限制，进入退避',
    '详情接口连续被拒，重抓列表后继续',
    '岗位来源刷新失败，进入来源级自动重试',
    '混合投递池当前来源补充完成',
    '当前取岗步骤本轮不可用，继续其他步骤',
    '当前取岗步骤暂时不可用，保留并稍后自动重试',
    '所有可用取岗步骤暂未到重试时间，任务保持运行',
    '暂时没有可继续使用的岗位来源，保留任务并等待补充',
    '本轮没有可处理岗位，任务保持运行并等待重新取岗',
    '本轮取岗准备失败，任务保持运行并稍后重试',
    '求职期望切换失败：未找到 BOSS 求职期望控件',
    '求职期望切换失败：未找到已配置的求职期望',
    '求职期望切换失败：岗位列表未就绪',
    '搜索方向岗位加载失败：搜索动作不可用',
    '搜索方向岗位加载失败：执行搜索动作失败',
    '搜索方向岗位列表等待超时',
    '来源切换失败：未执行整页刷新',
    '来源切换后等待目标来源超时',
    '混合投递池补充停止：下一页加载失败',
    '投递池首次补充跳过：来源翻页加载失败',
    '部分已配置求职期望已不存在，本次已跳过',
    '运行状态保存失败，已保留当前页面内存状态',
    '扩展本地存储接近上限',
  ])

  /** summarizeTask 的字段：每条诊断都带一遍，对运行事件没有信息量。 */
  const taskSummaryKeys = new Set([
    'taskId',
    'currentIndex',
    'stepCount',
    'completedStepCount',
    'startedAt',
    'page',
    'listLength',
    'success',
    'total',
    'runtimeHeartbeat',
    'poolWarmup',
    'activeBatch',
    'currentStep',
  ])

  const stopReasonLabels: Record<string, string> = {
    'manual-stop': '手动停止',
    'manual-pause': '手动暂停',
    'ai-unavailable': 'AI 不可用',
    'ai-retry': 'AI 冷却后自动重试',
    'session-unavailable': '页面会话失效',
    'security-check': '页面安全校验',
    'daily-limit': '今日额度已完成',
    'terminal-error': '运行错误',
    'runtime-reconnect': '等待插件重连',
    'source-retry': '来源稍后重试',
    'rate-limited': '平台限流退避',
    'waiting-for-page': '等待继续',
  }

  function formatRunEvent(message: string, detail: Record<string, unknown>) {
    if (message === '创建投递任务') {
      const steps = (detail.steps as Array<Record<string, unknown>> | undefined) ?? []
      const labels = steps.map((step) =>
        step.source === 'search'
          ? `搜索 · ${step.searchDirection ?? ''}`
          : `求职期望 · ${step.expectation ?? '当前期望'}`,
      )
      return `准备投递：${labels.join('、') || '无可用来源'}`
    }
    if (message === '投递任务退出') {
      if (detail.stopReason === 'worker-handoff')
        return String(detail.message ?? '当前页面已让出投递执行权')
      const reason = stopReasonLabels[String(detail.stopReason)] ?? String(detail.stopReason ?? '')
      if (detail.willResume === true) return `投递等待自动继续${reason ? `（${reason}）` : ''}`
      return `${detail.message ?? '投递任务结束'}${reason ? `（${reason}）` : ''}`
    }
    if (message === '投递运行周期摘要') {
      const pools = detail.remainingPools as Record<string, number> | undefined
      return [
        `本段运行 ${formatDuration(Number(detail.durationMs) || 0)}`,
        `处理 ${detail.processed ?? 0}`,
        `成功 ${detail.delivered ?? 0}`,
        `过滤 ${(Number(detail.hardFiltered) || 0) + (Number(detail.aiFiltered) || 0)}`,
        `重复 ${detail.duplicate ?? 0}`,
        pools ? `投递池剩余 ${(pools.group ?? 0) + (pools.search ?? 0)}` : '',
        Number(detail.pendingActiveBatch) > 0 ? `本批剩余 ${detail.pendingActiveBatch}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
    }
    if (isStaleCredentialRecovery(message, detail)) {
      const age = String(detail.message ?? '').match(/已放置 (\d+) 分钟/)?.[1]
      return age
        ? `列表凭据已放置 ${age} 分钟，已重新抓取列表后继续（未向 BOSS 发出请求）`
        : '列表凭据已过期，已重新抓取列表后继续（未向 BOSS 发出请求）'
    }
    if (message === '混合投递池当前来源补充完成') {
      const source = sourceLabelMap[detail.source as DeliveryLimitSource] ?? String(detail.source)
      if (detail.outcome === 'stopped')
        return `补池已中断：${source}保留 ${detail.after ?? 0} 个可投岗位`
      const added = Number(detail.deliverableAdded ?? 0)
      const pages = Number(detail.loadedPages ?? 0)
      // 当前页的岗位在进入补池前就已写入，这时不用翻页。原来写成「新增 0 个（翻 0 页）」，
      // 读起来像补池失败了。
      if (added === 0 && pages === 0) {
        return `补池：${source}已有 ${detail.after ?? 0} 个可投，无需翻页`
      }
      return `补池：${source}新增 ${added} 个（翻 ${pages} 页），该来源可投 ${detail.after ?? 0} 个`
    }
    const rest = Object.fromEntries(
      Object.entries(detail).filter(([key, value]) => !taskSummaryKeys.has(key) && value != null),
    )
    return Object.keys(rest).length > 0 ? `${message}\n${JSON.stringify(rest)}` : message
  }

  /**
   * 凭据放久了是预期内的：暂停后再继续、或者一批跑得久，列表凭据就会过期。插件在本地判断、
   * 一个请求都不发，重抓列表后接着投。它和 BOSS 真的拒绝详情请求是两回事，不该标成「注意」。
   */
  function isStaleCredentialRecovery(message: string, detail: Record<string, unknown>) {
    // 按恢复时记下的标记判断，不按文案：上一版只认「岗位列表凭据已放置」这一种说法，
    // 「恢复 FIFO 批次前发现仍有岗位等待刷新凭据」就漏成了「注意」。
    return message === '详情接口连续被拒，重抓列表后继续' && detail.credentialsStale === true
  }

  function runEventState(message: string, detail: Record<string, unknown> = {}) {
    if (isStaleCredentialRecovery(message, detail)) return 'info' as const
    if (/异常退出|运行错误/.test(message)) return 'danger' as const
    if (/失败|停止|拦截|无效|不可用|超时|限制|中断|未被接受|上限|跳过|被拒/.test(message)) {
      return 'warning' as const
    }
    return 'info' as const
  }

  function logBatchDiagnostic(message: string, detail: Record<string, unknown> = {}) {
    const diagnostic = {
      ...detail,
      runtimeInstanceId: deliveryRuntimeInstanceId,
      route: location.pathname,
    }
    log.recordDiagnostic(message, diagnostic)
    if (runEventMessages.has(message)) {
      log.info('投递任务', formatRunEvent(message, detail), runEventState(message, detail))
      return
    }
    log.debug('投递批次', `${message}\n${JSON.stringify(diagnostic)}`)
  }

  return {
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
    pager,
    initPager,
    next,
    deliveryRuntimeInstanceId,
  }
}
