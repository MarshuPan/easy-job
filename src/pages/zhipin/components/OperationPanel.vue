<script lang="ts" setup>
import { Pause, Play, RotateCcw, Square } from 'lucide-vue-next'
import { computed, onMounted, ref, watch } from 'vue'

import { getRuntimeGreetingMode } from '@/config/greetingMode'
import { useDeliveryActivity } from '@/stores/deliveryActivity'
import { jobList } from '@/stores/jobs'
import { AgentButton, AgentMessage } from '@/ui/instrument'
import { delay } from '@/utils'
import { countRecentBossActions } from '@/utils/actionGateStore'

import { formatDuration } from '../runtime/deliveryServices'
import { useDeliveryRuntime } from '../runtime/useDeliveryRuntime'
import {
  buildDeliveryDashboard,
  buildDeliveryTaskTitle,
  type DeliveryFailureCategoryId,
} from '../utils/deliveryDashboard'
import { inferDeliveryLimitSource } from '../utils/deliveryLimit'
import { isDeliveryTask } from '../utils/deliveryTask'
import operationPanelRuntimeStyles from './OperationPanel.styles.css.txt?raw'
const props = withDefaults(
  defineProps<{
    visible?: boolean
    accountReady?: boolean
    runtimeReady?: boolean
  }>(),
  { visible: true, accountReady: true, runtimeReady: true },
)
const emit = defineEmits<{
  (event: 'open-settings'): void
  (event: 'show-search'): void
  (event: 'show-group'): void
  (event: 'show-logs'): void
}>()

const {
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
} = useDeliveryRuntime(props)
onMounted(ensureOperationPanelRuntimeStyles)
const failureCategoryHintMap: Record<DeliveryFailureCategoryId, string> = {
  jobFit: 'JD 筛选',
  hardFilter: '条件规则',
  dedupe: '公司 / HR',
  activity: '活跃 / 猎头',
  publish: '可重试',
  aiGreeting: 'AI 生成',
}
const operationPanelRuntimeStyleId = 'agent-delivery-operation-panel-runtime-style'
// Keep critical panel layout in JS so overwrite-style extension updates cannot leave new DOM with stale scoped CSS.
const greetingMode = computed(() => getRuntimeGreetingMode(getExecutionFormData(), conf.formData))
const greetingModeLabel = computed(
  () => ({ ai: 'AI 招呼语', custom: '自定义话术', none: '不发送文本' })[greetingMode.value],
)
const progressPercentage = computed(() =>
  Number(((todayData.success / dailyDeliveryLimit) * 100).toFixed(1)),
)
const dedupeStatus = computed(() => {
  const formData = getExecutionFormData()
  const items = []
  if (formData.sameCompanyFilter.value) items.push('同公司')
  if (formData.sameHrFilter.value) items.push('同HR')
  return items.length === 0 ? '未开启' : items.join(' + ')
})
const dashboard = computed(() =>
  buildDeliveryDashboard({
    dailyLimit: dailyDeliveryLimit,
    pools: {
      group: getConfiguredSourcePool('group'),
      search: getConfiguredSourcePool('search'),
    },
    records: log.data.value,
    targetDate: currentLocalDate.value,
    todayData,
    weights: {
      group: getConfiguredSourceWeight('group'),
      search: getConfiguredSourceWeight('search'),
    },
  }),
)
const taskTitle = computed(() =>
  buildDeliveryTaskTitle(
    deliver.currentData?.jobName,
    isDeliveryActive.value || isDeliveryWaiting.value || isDeliveryPaused.value,
  ),
)
const deliveryPaceText = computed(
  () =>
    `${getExecutionFormData().delay.deliveryInterval}-${getExecutionFormData().delay.deliveryIntervalMax} 秒随机`,
)
const batchRestText = computed(
  () =>
    `${getExecutionFormData().delay.batchSize} 个 / ${getExecutionFormData().delay.batchRestMinutes} 分钟`,
)
const currentSourceText = computed(() => sourceLabelMap[inferDeliveryLimitSource()])
const controlTransition = computed(
  () =>
    controlCommand.value?.kind ??
    pendingManualControl.value?.kind ??
    (common.deliverLock && common.deliverStop ? 'draining' : null),
)
const controlTransitionLabel = computed(
  () =>
    ({
      start: '正在启动',
      resume: '正在继续',
      recover: '正在恢复',
      pause: '正在暂停',
      stop: '正在结束',
      draining: '正在收尾',
    })[controlTransition.value ?? 'draining'],
)
/**
 * 后台的 waiting-for-page 是自动恢复态，不代表页面正在执行动作。
 * common.deliverStop + running 覆盖了暂停、限流、来源重试和运行时重连的 RPC 过渡窗口，
 * 避免在后台状态落盘前短暂又显示出「暂停」按钮或 loading。
 */
const isDeliveryWaiting = computed(() => {
  const status = durableDeliveryTask.value?.status
  return status === 'waiting-for-page' || (status === 'running' && common.deliverStop)
})
const isDeliveryActive = computed(
  () =>
    !isDeliveryWaiting.value &&
    ((common.deliverLock && !common.deliverStop) ||
      durableDeliveryTask.value?.status === 'running'),
)
const isDeliveryPaused = computed(
  () => !isDeliveryActive.value && durableDeliveryTask.value?.status === 'paused',
)
const runState = computed(() => {
  if (controlTransition.value != null)
    return { label: controlTransitionLabel.value, type: 'warning' as const }
  if (isDeliveryActive.value) return { label: '投递中', type: 'success' as const }
  if (isDeliveryWaiting.value) return { label: '等待中', type: 'warning' as const }
  if (isDeliveryPaused.value) return { label: '已暂停', type: 'warning' as const }
  if (durableDeliveryTask.value?.status === 'failed')
    return { label: '运行出错', type: 'warning' as const }
  if (durableDeliveryTask.value?.status === 'completed')
    return { label: '今日已完成', type: 'success' as const }
  if (common.deliverStop || durableDeliveryTask.value?.status === 'stopped')
    return { label: '已停止', type: 'warning' as const }
  return { label: '待启动', type: 'warning' as const }
})
const sourceDashboardRows = computed(() => dashboard.value.sourceRows)
const activeFailureCategories = computed(() =>
  dashboard.value.failureCategories.filter((item) => item.count > 0),
)
const sourcePoolCompositionText = computed(() => {
  const { group, search } = dashboard.value.sources
  const configured = `求职期望 ${formatPercent(group.targetPercent)} / 搜索 ${formatPercent(search.targetPercent)}`
  // 设定比例旁边给出今天的实际比例：真机上设 50/50、实际跑成 100/0，面板上看不出来。
  if (todayData.total <= 0) return configured
  return `${configured}（今天 ${formatPercent(group.actualPercent)} / ${formatPercent(search.actualPercent)}）`
})
const deliveryActivity = useDeliveryActivity()
const activityNow = ref(Date.now())
const listRefreshesLastHour = ref<number | null>(null)
const stageLabels: Record<string, string> = {
  JD筛选中: 'JD 筛选',
  打招呼语生成中: '生成招呼语',
  正在建立沟通: '建立沟通',
  正在打招呼: '发送招呼语',
}
/** 投递此刻在做什么：阶段显示已用时，等待显示剩余时间。 */
const activityText = computed(() => {
  const activity = deliveryActivity.value
  if (isDeliveryWaiting.value || isDeliveryPaused.value) {
    const checkpoint = durableDeliveryTask.value?.checkpoint
    if (!isDeliveryTask(checkpoint)) return ''
    const interruption = checkpoint.interruption
    if (checkpoint.batchRest && isDeliveryWaiting.value) {
      const left = checkpoint.batchRest.dueAt - activityNow.value
      return left > 0 ? `批次休息 · 还剩 ${formatDuration(left)}` : '休息已结束，等待岗位页面恢复'
    }
    if (interruption?.reason === 'ai-unavailable') {
      return `AI 服务自动重试已用完，检查模型服务后可继续 · ${interruption.message}`
    }
    if (checkpoint.retryAt != null && isDeliveryWaiting.value) {
      const label =
        interruption?.reason === 'ai-retry'
          ? `AI 服务不可用，自动重试 ${checkpoint.aiUnavailableAttempts ?? 0}/3`
          : interruption?.reason === 'source-retry'
            ? '来源暂时不可用，自动重试'
            : '等待任务自动恢复'
      return `${label} · 还剩 ${formatDuration(checkpoint.retryAt - activityNow.value)}`
    }
    if (isDeliveryWaiting.value) return '等待页面执行或后台重连，可暂停或结束任务'
    return interruption?.message ?? ''
  }
  if (activity == null) return ''
  if (activity.kind === 'wait' && activity.until != null) {
    return `${activity.label} · 还剩 ${formatDuration(activity.until - activityNow.value)}`
  }
  if (activity.kind === 'stage') {
    return `${stageLabels[activity.label] ?? activity.label} · 已用 ${formatDuration(activityNow.value - activity.since)}`
  }
  return `${activity.label}…`
})
/** 任务序列里当前亮起的是哪一步；等待时没有步骤在进行。 */
const currentSequenceStep = computed(() => {
  const activity = deliveryActivity.value
  if (!isDeliveryActive.value || activity == null) return null
  if (activity.kind === 'acquire') return '01'
  if (activity.kind !== 'stage') return null
  if (activity.label === 'JD筛选中') return '02'
  if (activity.label === '打招呼语生成中') return '03'
  if (activity.label === '正在建立沟通' || activity.label === '正在打招呼') return '04'
  return null
})
const etaText = computed(() => {
  const { remaining, estimatedRemainingSeconds } = dashboard.value.summary
  if (remaining === 0) return '今日额度已完成'
  if (estimatedRemainingSeconds == null) return `剩余 ${remaining} 个`
  return `剩余 ${remaining} 个 · 预计约 ${formatDuration(estimatedRemainingSeconds * 1000)}`
})
const compactStatusItems = computed(() =>
  [
    sourcePoolCompositionText.value,
    listRefreshesLastHour.value == null ? '' : `列表刷新 ${listRefreshesLastHour.value} 次/小时`,
    `AI 筛选 ${getExecutionFormData().aiFiltering.enable ? `≥ ${getExecutionFormData().aiFiltering.score}%` : '未开启'}`,
    greetingModeLabel.value,
    `节奏 ${deliveryPaceText.value}`,
    `批休 ${batchRestText.value}`,
    `去重 ${dedupeStatus.value}`,
  ].filter(Boolean),
)
const instrumentProgressStyle = computed(() => ({
  '--delivery-progress': `${Math.min(100, Math.max(0, progressPercentage.value))}%`,
}))
const heroStatusText = computed(() => {
  if (
    controlTransition.value === 'pause' ||
    controlTransition.value === 'stop' ||
    controlTransition.value === 'draining'
  )
    return pendingManualControl.value != null && controlCommand.value == null
      ? '执行已中断，等待后台重连以保存控制状态'
      : '正在结束当前处理并保存进度，请稍候'
  if (
    controlTransition.value === 'start' ||
    controlTransition.value === 'resume' ||
    controlTransition.value === 'recover'
  )
    return '正在读取任务并准备执行，可暂停或结束'
  if (isDeliveryActive.value) {
    return `${currentSourceText.value}来源 · ${activityText.value || '投递流程运行中'}`
  }
  if (isDeliveryWaiting.value)
    return `${currentSourceText.value}来源 · ${activityText.value || '等待自动继续'}`
  if (isDeliveryPaused.value)
    return `${currentSourceText.value}来源 · 已暂停，可继续或结束本轮${activityText.value ? ` · ${activityText.value}` : ''}`
  if (common.deliverStop || durableDeliveryTask.value?.status === 'stopped')
    return `${currentSourceText.value}来源 · 任务已停止`
  const poolState = dashboard.value.summary.pending > 0 ? '投递池已就绪' : '等待获取岗位'
  return `${currentSourceText.value}来源 · ${poolState} · 下一步：JD 筛选`
})
const taskSequence = computed(() => {
  const current = currentSequenceStep.value
  const pending = dashboard.value.summary.pending
  const attentionCount = dashboard.value.summary.attentionCount
  const filtering = getExecutionFormData().aiFiltering
  const stepState = (number: string, fallback: 'complete' | 'idle' = 'idle') => {
    if (current == null) return fallback
    if (number === current) return 'current'
    return number < current ? 'complete' : 'idle'
  }
  const describe = (number: string, idleText: string) =>
    number === current ? activityText.value : idleText
  return [
    {
      number: '01',
      label: '获取岗位',
      description: describe('01', pending > 0 ? `投递池 ${pending} 个可投` : '等待获取岗位'),
      state: stepState('01', pending > 0 ? 'complete' : 'idle'),
    },
    {
      number: '02',
      label: 'JD 筛选',
      description: describe(
        '02',
        filtering.enable ? `AI 匹配 ≥ ${filtering.score}%` : 'AI 匹配未开启',
      ),
      state: stepState('02'),
    },
    {
      number: '03',
      label: greetingMode.value === 'custom' ? '准备固定话术' : '生成招呼语',
      description: describe('03', greetingModeLabel.value),
      state: stepState('03'),
    },
    {
      number: '04',
      label: '建立沟通',
      description: describe('04', '建立沟通并发送招呼语'),
      state: stepState('04'),
    },
    {
      number: '!',
      label: '需要关注',
      // 只算异常：过滤是正常结论，说明岗位不对口，不需要用户做什么。
      description: attentionCount > 0 ? `异常 ${attentionCount} 条` : '当前没有异常',
      state: attentionCount > 0 ? 'warning' : 'idle',
    },
  ] as const
})

async function refreshListRefreshCount() {
  try {
    listRefreshesLastHour.value = await countRecentBossActions(
      ['pageNext', 'navigate'],
      60 * 60_000,
    )
  } catch {
    // 只是展示，读不到就不显示，不影响投递。
  }
}
// Only these two timers serve the view. Ownership, recovery and delivery
// heartbeats remain live while the panel is closed.
watch(
  () => props.visible,
  (visible, _, onCleanup) => {
    if (!visible) return
    activityNow.value = Date.now()
    const activityClock = window.setInterval(() => {
      activityNow.value = Date.now()
    }, 1_000)
    void refreshListRefreshCount()
    const listRefreshCountTimer = window.setInterval(() => void refreshListRefreshCount(), 30_000)
    onCleanup(() => {
      window.clearInterval(activityClock)
      window.clearInterval(listRefreshCountTimer)
    })
  },
  { immediate: true },
)

function ensureOperationPanelRuntimeStyles() {
  if (document.getElementById(operationPanelRuntimeStyleId)) return
  const style = document.createElement('style')
  style.id = operationPanelRuntimeStyleId
  style.textContent = operationPanelRuntimeStyles
  document.head.appendChild(style)
}

function formatPercent(value: number) {
  return `${Number.isInteger(value) ? value : value.toFixed(1)}%`
}

function formatInstrumentNumber(value: number, digits: number) {
  return String(value).padStart(digits, '0')
}

function resetFilter() {
  const reset = jobList.resetPendingDeliveryPool()
  AgentMessage.info(reset > 0 ? `已重置 ${reset} 个岗位为待处理` : '投递池没有需要重置的岗位')
}
</script>

<template>
  <section v-if="props.visible" class="operation-panel">
    <section class="operation-panel__instrument-head">
      <div class="operation-panel__capacity" :style="instrumentProgressStyle">
        <p>TODAY / DELIVERED</p>
        <strong
          >{{ formatInstrumentNumber(todayData.success, 3) }}
          <small>/ {{ dailyDeliveryLimit }}</small></strong
        >
        <div
          class="operation-panel__ruler"
          role="progressbar"
          aria-label="今日投递进度"
          aria-valuemin="0"
          :aria-valuemax="dailyDeliveryLimit"
          :aria-valuenow="todayData.success"
        />
        <span>{{ etaText }}</span>
      </div>
      <div class="operation-panel__hero-copy">
        <div class="operation-panel__task-meta">
          <span :class="['operation-panel__run-state', `is-${runState.type}`]">
            <i />
            {{ runState.label }}
          </span>
        </div>
        <h3>{{ taskTitle }}</h3>
        <span>{{ heroStatusText }}</span>
      </div>
      <div class="operation-panel__hero-actions operation-panel__command-bank">
        <AgentButton class="operation-panel__command-button" plain @click="emit('open-settings')">
          运行配置
        </AgentButton>
        <div class="operation-panel__command-group">
          <template
            v-if="
              controlTransition === 'pause' ||
              controlTransition === 'stop' ||
              controlTransition === 'draining'
            "
          >
            <AgentButton class="operation-panel__command-button" disabled>
              {{ controlTransitionLabel }}
            </AgentButton>
            <AgentButton
              v-if="controlTransition === 'pause'"
              class="operation-panel__command-button is-warning"
              type="warning"
              @click="stopDeliver"
            >
              <Square :size="14" fill="currentColor" aria-hidden="true" />结束
            </AgentButton>
          </template>
          <template
            v-else-if="
              controlTransition === 'start' ||
              controlTransition === 'resume' ||
              controlTransition === 'recover'
            "
          >
            <AgentButton class="operation-panel__command-button" @click="pauseDeliver"
              >暂停</AgentButton
            >
            <AgentButton
              class="operation-panel__command-button is-warning"
              type="warning"
              @click="stopDeliver"
              >结束</AgentButton
            >
          </template>
          <AgentButton
            v-else-if="isDeliveryActive"
            class="operation-panel__command-button is-warning"
            type="warning"
            @click="pauseDeliver"
          >
            <Pause :size="14" fill="currentColor" aria-hidden="true" />
            暂停
          </AgentButton>
          <template v-else-if="isDeliveryPaused">
            <AgentButton
              class="operation-panel__command-button is-primary"
              type="primary"
              :disabled="common.deliverLock"
              @click="resumeFromPause"
            >
              <Play :size="15" :stroke-width="0" fill="currentColor" aria-hidden="true" />
              继续
            </AgentButton>
            <AgentButton
              class="operation-panel__command-button is-warning"
              type="warning"
              @click="stopDeliver"
            >
              <Square :size="14" fill="currentColor" aria-hidden="true" />
              结束
            </AgentButton>
          </template>
          <template v-else-if="isDeliveryWaiting">
            <AgentButton class="operation-panel__command-button" @click="pauseDeliver">
              <Pause :size="14" fill="currentColor" aria-hidden="true" />
              暂停
            </AgentButton>
            <AgentButton
              class="operation-panel__command-button is-warning"
              type="warning"
              @click="stopDeliver"
            >
              <Square :size="14" fill="currentColor" aria-hidden="true" />
              结束
            </AgentButton>
          </template>
          <AgentButton
            v-else
            class="operation-panel__command-button is-primary"
            type="primary"
            :disabled="!accountReady || common.deliverLock || controlTransition != null"
            @click="startBatch"
          >
            <Play :size="15" :stroke-width="0" fill="currentColor" aria-hidden="true" />
            开始投递
          </AgentButton>
          <AgentButton
            v-if="
              controlTransition == null &&
              !isDeliveryActive &&
              !isDeliveryPaused &&
              !isDeliveryWaiting &&
              common.deliverStop
            "
            class="operation-panel__command-button is-warning"
            type="warning"
            @click="resetFilter"
          >
            <RotateCcw :size="15" aria-hidden="true" />
            重置待处理
          </AgentButton>
        </div>
      </div>
    </section>

    <section class="operation-panel__summary">
      <div class="operation-panel__metric-card">
        <div>
          <p>投递率</p>
          <strong>{{ formatPercent(dashboard.summary.successRate) }}</strong>
        </div>
        <span>投出 {{ dashboard.summary.success }} · 处理 {{ dashboard.summary.processed }}</span>
      </div>
      <div class="operation-panel__metric-card">
        <div>
          <p>投递池待处理</p>
          <strong>{{ formatInstrumentNumber(dashboard.summary.pending, 3) }}</strong>
        </div>
        <span>
          求职期望 {{ dashboard.sources.group.pending }} · 搜索
          {{ dashboard.sources.search.pending }}
        </span>
      </div>
      <div class="operation-panel__metric-card">
        <div>
          <p>暂缓 · 凭据过期</p>
          <strong>{{ formatInstrumentNumber(dashboard.summary.deferred, 3) }}</strong>
        </div>
        <span>抓到新列表后自动恢复 · 可重试 {{ dashboard.summary.retryableFailures }}</span>
      </div>
    </section>

    <section class="operation-panel__dashboard-grid">
      <div class="operation-panel__dashboard-card operation-panel__dashboard-card--sources">
        <div class="operation-panel__section-head">
          <p>来源效率</p>
          <span>SOURCE / TODAY</span>
        </div>
        <div class="operation-panel__source-table" role="table" aria-label="来源效率">
          <div class="operation-panel__source-table-head" role="row">
            <span>来源</span>
            <span>待处理</span>
            <span>处理</span>
            <span>成功</span>
            <span>过滤</span>
            <span>异常</span>
            <span>成功率</span>
          </div>
          <div
            v-for="item in sourceDashboardRows"
            :key="item.source"
            class="operation-panel__source-table-row"
            role="row"
          >
            <AgentButton
              v-if="item.source === 'group'"
              class="operation-panel__source-name"
              link
              @click="emit('show-group')"
            >
              {{ item.label }}
            </AgentButton>
            <span v-else class="operation-panel__source-name">{{ item.label }}</span>
            <span>{{ item.pending }}</span>
            <span>{{ item.processed }}</span>
            <span>{{ item.success }}</span>
            <span>{{ item.filtered }}</span>
            <span>{{ item.failed }}</span>
            <span>{{ formatPercent(item.successRate) }}</span>
          </div>
        </div>
        <div class="operation-panel__section-head operation-panel__section-head--subsection">
          <p>最近记录归因</p>
          <span>RECENT / FILTER + ERROR</span>
        </div>
        <div v-if="activeFailureCategories.length > 0" class="operation-panel__failure-list">
          <div
            v-for="item in activeFailureCategories"
            :key="item.id"
            class="operation-panel__failure-row"
          >
            <span>{{ item.label }}</span>
            <strong>{{ item.count }}</strong>
            <span>{{ failureCategoryHintMap[item.id] }}</span>
          </div>
        </div>
        <div v-else class="operation-panel__empty-state">暂无失败记录</div>
      </div>

      <div class="operation-panel__dashboard-card operation-panel__dashboard-card--sequence">
        <div class="operation-panel__section-head">
          <p>任务序列</p>
          <span>SEQUENCE</span>
        </div>
        <div class="operation-panel__sequence">
          <div
            v-for="item in taskSequence"
            :key="item.number"
            class="operation-panel__sequence-step"
          >
            <span class="operation-panel__step-number">{{ item.number }}</span>
            <span class="operation-panel__step-copy">
              <strong>{{ item.label }}</strong>
              <span>{{ item.description }}</span>
            </span>
            <i :class="['operation-panel__step-signal', `is-${item.state}`]" />
          </div>
        </div>
      </div>
    </section>

    <section class="operation-panel__status-strip">
      <p>运行参数</p>
      <div>
        <span v-for="item in compactStatusItems" :key="item">{{ item }}</span>
      </div>
    </section>
  </section>
</template>
