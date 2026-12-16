import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  cachePipelineResultMock,
  common,
  createHandleMock,
  delayMock,
  flushMock,
  formData,
  hydrateMock,
  jobListRef,
  logRecords,
  resolveRuntimeJobMock,
  logFinishDeliveryMock,
  logInfoMock,
  logStartDeliveryMock,
  logTouchDeliveryMock,
  sendPublishReqMock,
  statistics,
} = vi.hoisted(() => ({
  cachePipelineResultMock: vi.fn(async () => undefined),
  common: {
    deliverLock: false,
    deliverStop: false,
  },
  createHandleMock: vi.fn(),
  delayMock: vi.fn(async (_milliseconds: number): Promise<void> => undefined),
  flushMock: vi.fn(async () => undefined),
  hydrateMock: vi.fn(async () => undefined),
  formData: {
    aiGreeting: { enable: true },
    customGreeting: { enable: false },
    delay: {
      batchRestMinutes: 0,
      batchSize: 30,
      deliveryInterval: 0,
      deliveryIntervalMax: 0,
    },
    deliveryLimit: { group: 20, search: 20 },
  },
  jobListRef: { value: [] as any[] },
  logRecords: [] as any[],
  resolveRuntimeJobMock: vi.fn((job) => job),
  logFinishDeliveryMock: vi.fn(),
  logInfoMock: vi.fn(),
  logStartDeliveryMock: vi.fn(),
  logTouchDeliveryMock: vi.fn(),
  sendPublishReqMock: vi.fn(
    async (_data: any, _unused: unknown, _retry: number, _extra: any, ctx: any) => {
      ctx.publish = { ok: true, attempts: 1, code: 0, message: 'Success' }
    },
  ),
  statistics: {
    todayData: {
      date: '2026-07-07',
      success: 0,
      total: 0,
      groupSuccess: 0,
      searchSuccess: 0,
      groupTotal: 0,
      searchTotal: 0,
      groupFiltered: 0,
      searchFiltered: 0,
    } as any,
    flush: vi.fn(async () => undefined),
    updateStatistics: vi.fn(async () => undefined),
  },
}))

vi.mock('@/utils/actionGateStore', () => ({
  // 闸门是基础设施，业务单测不该去跑真实存储；它自己的行为由 actionGate/actionGateStore 的单测覆盖。
  acquireBossAction: vi.fn(async () => true),
  getCurrentPaceMultiplier: vi.fn(async () => 1),
  resetActionGate: vi.fn(async () => undefined),
}))

vi.mock('@/composables/useApplying', async () => {
  const actual = await vi.importActual<typeof import('@/composables/useApplying')>(
    '@/composables/useApplying',
  )
  return {
    ...actual,
    cachePipelineResult: cachePipelineResultMock,
    createHandle: createHandleMock,
    sendPublishReq: sendPublishReqMock,
  }
})

vi.mock('@/composables/useCommon', () => ({
  useCommon: () => common,
}))

vi.mock('@/composables/useStatistics', () => ({
  useStatistics: () => statistics,
}))

vi.mock('@/stores/conf', () => ({
  useConf: () => ({
    availableJobExpectations: [
      {
        id: '101',
        positionName: 'AI 产品经理',
      },
    ],
    formData,
  }),
}))

vi.mock('@/stores/jobs', () => ({
  jobList: {
    _list: jobListRef,
    resolveRuntimeJob: resolveRuntimeJobMock,
  },
}))

const paceDiagnostic = vi.hoisted(() => vi.fn())
vi.mock('@/stores/log', async () => {
  const actual = await vi.importActual<typeof import('@/stores/log')>('@/stores/log')
  return {
    ...actual,
    useLog: () => ({
      // useLog() 暴露的是 Ref<log[]>，mock 必须保持同样的形状。
      // 曾经把它 mock 成裸数组，导致 getPendingGreetingRetryRecords 的
      // Array.isArray(log.data) 恒为 false，招呼语续发链路长期不执行而测试全绿。
      data: { value: logRecords },
      flush: flushMock,
      hydrate: hydrateMock,
      refreshGreetingRecords: vi.fn(async () => undefined),
      finishDelivery: logFinishDeliveryMock,
      info: logInfoMock,
      debug: logInfoMock,
      recordDiagnostic: paceDiagnostic,
      startDelivery: logStartDeliveryMock,
      touchDelivery: logTouchDeliveryMock,
    }),
  }
})

vi.mock('@/utils', () => ({
  delay: delayMock,
  getCurDay: () => '2026-07-07',
}))

vi.mock('@/utils/logger', () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
  },
}))

// 每日上限必须与实现一致：mock 成另一个数值会让所有额度相关断言测的是一个
// 生产中不存在的阈值，真正的边界问题反而测不出来。
vi.mock('../utils/deliveryLimit', async () => {
  const actual =
    await vi.importActual<typeof import('../utils/deliveryLimit')>('../utils/deliveryLimit')
  return {
    ...actual,
    getDeliveryLimit: vi.fn(() => 20),
    getDeliveryLimitSource: vi.fn(() => 'group'),
  }
})

vi.mock('@/ui/instrument', () => ({
  AgentMessage: {
    error: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}))

import {
  AIFilteringError,
  AIProviderError,
  GreetError,
  GreetingGenerationError,
  JobDetailAccessError,
  JobDataIncompleteError,
  JobTitleError,
  JobUnavailableError,
  PublishError,
  RateLimitError,
} from '@/types/deliverError'
import { ActionGateTimeoutError } from '@/utils/actionGate'
import { getCurrentPaceMultiplier } from '@/utils/actionGateStore'

import { DAILY_DELIVERY_LIMIT } from '../utils/deliveryLimit'
import { useDeliver } from './useDeliver'

afterEach(() => {
  document.querySelectorAll('[data-test-security-check]').forEach((node) => node.remove())
  window.history.replaceState({}, '', '/web/geek/jobs')
})

function createJob(encryptJobId: string) {
  const status = {
    msg: '等待中',
    status: 'wait',
    setStatus(nextStatus: string, msg?: string) {
      status.status = nextStatus
      status.msg = msg ?? ''
    },
  }

  return {
    brandName: `公司-${encryptJobId}`,
    encryptJobId,
    expectId: 101,
    jobName: `岗位-${encryptJobId}`,
    status,
  }
}

describe('useDeliver job list flow', () => {
  beforeEach(() => {
    // 曲线倍率是全局 mock，用例之间必须还原，否则前一条会把后一条的节奏基准带偏。
    vi.mocked(getCurrentPaceMultiplier).mockResolvedValue(1)
    setActivePinia(createPinia())
    vi.clearAllMocks()
    common.deliverLock = false
    common.deliverStop = false
    statistics.todayData.date = '2026-07-07'
    statistics.todayData.success = 0
    statistics.todayData.total = 0
    statistics.todayData.groupSuccess = 0
    statistics.todayData.searchSuccess = 0
    statistics.todayData.groupTotal = 0
    statistics.todayData.searchTotal = 0
    statistics.todayData.groupFiltered = 0
    statistics.todayData.searchFiltered = 0
    formData.aiGreeting.enable = true
    formData.customGreeting.enable = false
    formData.delay.deliveryInterval = 0
    formData.delay.deliveryIntervalMax = 0
    formData.delay.batchSize = 30
    formData.delay.batchRestMinutes = 0
    logRecords.splice(0)
    hydrateMock.mockResolvedValue(undefined)
    delayMock.mockImplementation(async () => undefined)

    logStartDeliveryMock.mockImplementation((job: any, data: any) => ({
      createdAt: Date.now(),
      data,
      job,
      state: 'info',
      state_name: '待处理',
      title: job.jobName,
    }))
  })

  it('processes a job when the page only carries the post-verification marker', async () => {
    window.history.replaceState({}, '', '/web/geek/jobs?_security_check=1_123')
    formData.aiGreeting.enable = false
    jobListRef.value = [createJob('after-verification')]
    createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting: vi.fn() })

    expect(await useDeliver().jobListHandle()).toBe('completed')
    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(statistics.todayData.success).toBe(1)
  })

  it('keeps a job pending during visible verification and resumes without double counting', async () => {
    formData.aiGreeting.enable = false
    const job = createJob('pending-verification')
    jobListRef.value = [job]
    createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting: vi.fn() })
    const challenge = document.createElement('form')
    challenge.setAttribute('data-test-security-check', '')
    challenge.innerHTML = '<h2>安全验证</h2><input name="answer">'
    document.body.append(challenge)
    const deliver = useDeliver()

    expect(await deliver.jobListHandle()).toBe('securityCheck')
    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(job.status.status).toBe('wait')
    expect(statistics.todayData.total).toBe(0)

    challenge.remove()
    common.deliverStop = false
    expect(await deliver.jobListHandle()).toBe('completed')
    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(statistics.todayData.total).toBe(1)
    expect(statistics.todayData.success).toBe(1)
  })

  it('yields at a job checkpoint and resumes without counting a filtered job twice', async () => {
    const jobs = [createJob('fast-filter-1'), createJob('fast-filter-2')]
    jobListRef.value = jobs
    createHandleMock.mockResolvedValue({
      before: [
        async () => {
          throw new JobTitleError('不符合岗位要求')
        },
      ],
      after: [],
      retryGreeting: vi.fn(),
    })
    const deliver = useDeliver()
    const hooks = { taskId: 'supply-task', shouldRefill: vi.fn(() => true) }
    expect(await deliver.jobListHandle(undefined, undefined, hooks)).toBe('refill')
    expect(jobs[0].status.status).toBe('filtered')
    expect(jobs[1].status.status).toBe('wait')
    expect(statistics.todayData.total).toBe(1)
    expect(deliver.getProcessingDurations('supply-task')).toHaveLength(1)

    hooks.shouldRefill.mockReturnValue(false)
    expect(await deliver.jobListHandle(undefined, undefined, hooks)).toBe('completed')
    expect(statistics.todayData.total).toBe(2)
    expect(logFinishDeliveryMock).toHaveBeenCalledTimes(2)
    expect(deliver.getProcessingDurations('supply-task')).toHaveLength(2)
    expect(deliver.getProcessingDurations('another-task')).toEqual([])
  })

  it('plans replenishment before pace and rest waits and excludes batch rest from consumption', async () => {
    const clock = { now: Date.now() }
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
    vi.spyOn(Math, 'random').mockReturnValue(1)
    const startedAt = clock.now
    delayMock.mockImplementation(async (seconds: number) => {
      clock.now += seconds * 1000
    })
    formData.delay.deliveryInterval = 40
    formData.delay.deliveryIntervalMax = 40
    formData.delay.batchSize = 1
    formData.delay.batchRestMinutes = 10
    jobListRef.value = [createJob('wait-and-rest')]
    createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting: vi.fn() })
    const idleTimes: number[] = []
    const deliver = useDeliver()

    await deliver.jobListHandle(undefined, undefined, {
      taskId: 'wait-task',
      onIdle: () => {
        idleTimes.push(clock.now)
      },
    })

    expect(idleTimes).toEqual([startedAt, startedAt + 40_000])
    expect(clock.now - startedAt).toBe(640_000)
    expect(deliver.getProcessingDurations('wait-task')).toEqual([40_000])
  })

  it('does not yield to acquisition after a manual stop during a pace wait', async () => {
    jobListRef.value = [createJob('stop-at-idle'), createJob('still-pending')]
    formData.delay.deliveryInterval = 40
    formData.delay.deliveryIntervalMax = 40
    createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting: vi.fn() })
    const shouldRefill = vi.fn(() => true)
    const result = await useDeliver().jobListHandle(undefined, undefined, {
      taskId: 'stop-task',
      onIdle: () => {
        common.deliverStop = true
      },
      shouldRefill,
    })
    expect(result).toBe('stopped')
    expect(shouldRefill).not.toHaveBeenCalled()
    expect(jobListRef.value[1].status.status).toBe('wait')
    expect(jobListRef.value[0].status.status).toBe('wait')
    expect(sendPublishReqMock).not.toHaveBeenCalled()
  })

  it('does not establish communication after a manual stop during filtering', async () => {
    const job = createJob('job-stop-before-publish')
    jobListRef.value = [job]
    const after = vi.fn()
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async () => {
          common.deliverStop = true
        }),
      ],
      after: [after],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('stopped')
    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(after).not.toHaveBeenCalled()
    expect(job.status).toMatchObject({ status: 'wait', msg: '已停止，可再次手动投递' })
    expect(logFinishDeliveryMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ name: '手动停止' }),
      expect.objectContaining({
        deliveryStage: '投递失败',
        state: '已停止',
        retryable: true,
      }),
    )
  })

  it('defers the source instead of burning the job when the local gate is saturated', async () => {
    // 撞上硬顶是「跑太快」的信号，不是这个岗位的错。原来它顺着未知错误走成岗位失败并
    // 清掉检查点，方向正好反了：应该停下、岗位留在待处理、检查点保住。
    const job = createJob('job-gate-timeout')
    jobListRef.value = [job]
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async () => {
          throw new ActionGateTimeoutError('detail', 15 * 60_000)
        }),
      ],
      after: [],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('sourceDeferred')
    expect(job.status.status).toBe('wait')
    expect(sendPublishReqMock).not.toHaveBeenCalled()
  })

  it('records which pace band produced the wait, not just the wait', async () => {
    paceDiagnostic.mockClear()
    // 只看到「目标 22 秒」判断不出该不该调曲线：同一个数可能来自 1.8 档，
    // 也可能来自用户把配置调小了，两者要采取的动作完全相反。
    vi.mocked(getCurrentPaceMultiplier).mockResolvedValue(1.8)
    formData.delay.deliveryInterval = 40
    formData.delay.deliveryIntervalMax = 40
    // 使用同一个模拟时钟核对计划时间和唤醒时间。
    const clock = { now: Date.now() }
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
    delayMock.mockImplementation(async (seconds: number) => {
      clock.now += seconds * 1000
    })
    jobListRef.value = [createJob('job-pace-log')]
    createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting: vi.fn() })

    try {
      await useDeliver().jobListHandle()
    } finally {
      nowSpy.mockRestore()
    }

    const paceLog = logInfoMock.mock.calls.find(([stage]) => stage === '投递节奏')
    expect(paceLog).toBeDefined()
    expect(String(paceLog?.[1])).toContain('"paceMultiplier":1.8')
    const wake = paceDiagnostic.mock.calls.find(([name]) => name === '投递等待结束')?.[1]
    expect(wake).toMatchObject({
      phase: 'before-publish',
      jobId: 'job-pace-log',
      lateMs: 0,
      visibilityAtWake: document.visibilityState,
    })
    expect(wake.wokeAt).toBe(wake.dueAt)
  })

  it('runs a job faster early in a session than late in one', async () => {
    // 决定吞吐的是这个目标耗时，不是闸门。曲线只接闸门等于白接：真正卡住速度的一项没动。
    //
    // 耗时是重尾分布抽出来的，单次采样必然偶发假红——所以比的是中位数，不是某一次。
    const measure = async (multiplier: number, index: number) => {
      vi.mocked(getCurrentPaceMultiplier).mockResolvedValue(multiplier)
      delayMock.mockClear()
      formData.delay.deliveryInterval = 40
      formData.delay.deliveryIntervalMax = 40
      const clock = { now: Date.now() }
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
      delayMock.mockImplementation(async (seconds: number) => {
        clock.now += seconds * 1000
      })
      jobListRef.value = [createJob(`job-pace-${multiplier}-${index}`)]
      createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting: vi.fn() })
      try {
        await useDeliver().jobListHandle()
      } finally {
        nowSpy.mockRestore()
      }
      return delayMock.mock.calls.reduce((sum, [seconds]) => sum + Number(seconds) * 1000, 0)
    }
    // 这里要比的是「同一档节奏的典型耗时」，不是某一次抽样。原来靠多抽几次取中位数逼近，
    // 但耗时是重尾分布，样本中位数本身方差不小——整套并行跑时仍会偶发假红，加到 31 个样本
    // 也只是把概率压低，没有消掉。
    //
    // 改成把随机源钉死：延迟走 Box-Muller，u=0.5、v=0.25 时 cos(2π·0.25)=0，高斯项为 0，
    // 抽样值恰好落在中位数上。于是「典型耗时」不用估计，直接就是它，一个样本即可。
    const withFixedRandom = async (multiplier: number) => {
      let call = 0
      const spy = vi.spyOn(Math, 'random').mockImplementation(() => (call++ % 2 === 0 ? 0.5 : 0.25))
      try {
        return await measure(multiplier, 0)
      } finally {
        spy.mockRestore()
      }
    }

    const early = await withFixedRandom(1.8)
    const late = await withFixedRandom(0.75)

    expect(early).toBeLessThan(late)
    // 加速只能到配置的硬下限，不能突破；长会话仍可放慢。
    expect(early).toBe(40_000)
    expect(late).toBeGreaterThan(40_000)
  })

  it('paces a job that was only looked at, not just the ones actually delivered', async () => {
    // 节奏原来只在真的投出去之后才等。一页里被 AI 或岗位规则筛掉的岗位是零等待，
    // 而它们每一个都已经向 BOSS 要过一次详情——几秒内连打十几次比投递本身更像脚本。
    //
    // 和曲线那条一样比中位数：耗时是重尾分布抽出来的，单次采样会偶发假红。
    const measure = async (index: number) => {
      formData.delay.deliveryInterval = 40
      formData.delay.deliveryIntervalMax = 40
      delayMock.mockClear()
      const clock = { now: Date.now() }
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
      delayMock.mockImplementation(async (seconds: number) => {
        clock.now += seconds * 1000
      })
      jobListRef.value = [createJob(`job-browsed-only-${index}`)]
      createHandleMock.mockResolvedValue({
        before: [
          vi.fn(async (_args: unknown, ctx: any) => {
            // 取过详情，然后被过滤掉——最常见的一类岗位。
            ctx.detailAttempted = true
            ctx.detailFetched = true
            throw new AIFilteringError('AI匹配度不足')
          }),
        ],
        after: [],
        retryGreeting: vi.fn(),
      })
      try {
        await useDeliver().jobListHandle()
      } finally {
        nowSpy.mockRestore()
      }
      return delayMock.mock.calls.reduce((sum, [seconds]) => sum + Number(seconds) * 1000, 0)
    }

    const samples: number[] = []
    for (let i = 0; i < 11; i++) samples.push(await measure(i))
    const median = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]

    expect(sendPublishReqMock).not.toHaveBeenCalled()
    // 只看不投走的是折扣比例（30%~55%），所以既要明显大于零，也不该等满整轮。
    expect(median).toBeGreaterThan(40_000 * 0.2)
    expect(median).toBeLessThan(40_000)
  })

  it('counts detail failures consecutively, not cumulatively over the whole run', async () => {
    // 「连续」不清零就是「累计」：第 5 个失败一次、第 30 个失败一次、第 80 个再失败一次
    // 也会停，中间七十多个全成功也不算数。停下来的门槛必须是「问题正在持续」。
    jobListRef.value = [
      createJob('fail-1'),
      createJob('ok-1'),
      createJob('fail-2'),
      createJob('ok-2'),
      createJob('fail-3'),
    ]
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async (args: any, ctx: any) => {
          ctx.detailAttempted = true
          if (String(args.data.encryptJobId).startsWith('fail')) {
            throw new JobUnavailableError('取岗位详情失败，已跳过该岗位：详情接口返回异常')
          }
          ctx.detailFetched = true
        }),
      ],
      after: [],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    // 三次失败之间各夹着一次成功，不构成「连续」，整轮应该跑完而不是中途暂停。
    expect(result).toBe('completed')
  })

  it('skips a job whose data is incomplete instead of ending the whole run', async () => {
    // 岗位名为空、地址为空、通勤查不出来——这些是这一条数据的问题，和后面几十个岗位没有
    // 关系。原来它们和「账号 uid 拿不到」「高德 Key 没配」共用 RetryablePipelineError，
    // 走同一条终止分支，于是一条脏数据判了整轮的死刑。
    jobListRef.value = [createJob('bad-1'), createJob('ok-1'), createJob('ok-2')]
    const seen: string[] = []
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async (args: any, ctx: any) => {
          seen.push(String(args.data.encryptJobId))
          ctx.detailAttempted = true
          if (String(args.data.encryptJobId).startsWith('bad')) {
            throw new JobDataIncompleteError('岗位地址为空，无法执行工作地址筛选')
          }
          ctx.detailFetched = true
        }),
      ],
      after: [],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('completed')
    // 坏数据那个之后的两个都要跑到——这才是「一条脏数据没有判整轮死刑」。
    expect(seen).toEqual(['bad-1', 'ok-1', 'ok-2'])
  })

  it('bails out of the batch when job after job cannot be evaluated', async () => {
    // 连着三个都评不上说明问题不在单个岗位上，继续磨这一批没有意义——但也不是收工。
    // 交给上层重抓列表换一批新凭据（recoverFromDetailRefusal），那正是用户手动点继续
    // 时发生的事；反复重抓仍然不行才真的停。
    jobListRef.value = [
      createJob('bad-1'),
      createJob('bad-2'),
      createJob('bad-3'),
      createJob('ok-1'),
    ].map((item) => ({
      ...item,
      deliveryCredentialOrigin: { source: 'search' as const, page: 1 },
    }))
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async (args: any, ctx: any) => {
          ctx.detailAttempted = true
          throw new JobDetailAccessError('详情接口返回异常：您的环境存在异常.（code 37）', {
            code: 37,
            kind: 'platform-rejected',
          })
        }),
      ],
      after: [],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    // 不是 terminalError：收工是上层刷新/冷却策略的决定，不在这一层。
    expect(result).toBe('detailRefused')
    expect(common.deliverStop).toBe(false)
    expect(jobListRef.value.slice(0, 3).every((item: any) => item.credentialRefreshRequired)).toBe(
      true,
    )
    expect(cachePipelineResultMock).not.toHaveBeenCalled()
  })

  it('defers a stale legacy job without an origin and continues later jobs', async () => {
    const legacy = createJob('legacy-without-origin')
    const later = createJob('later-job')
    jobListRef.value = [legacy, later]
    const before = vi.fn(async ({ data }: any, ctx: any) => {
      ctx.detailAttempted = true
      if (data.encryptJobId === legacy.encryptJobId) {
        throw new JobDetailAccessError('旧凭据已失效', {
          kind: 'credentials-stale',
        })
      }
      ctx.detailFetched = true
    })
    createHandleMock.mockResolvedValue({ before: [before], after: [], retryGreeting: vi.fn() })

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('completed')
    expect(legacy).toMatchObject({
      credentialRefreshRequired: false,
      credentialRefreshDeferred: true,
      credentialRefreshReason: 'credentials-stale',
      status: { status: 'wait' },
    })
    expect(before).toHaveBeenCalledTimes(2)
    // 凭据过期的岗位没被评估、也没发出投递，刷新后会重投。运行日志写成「注意 · 失败」，
    // 真机上用户就以为这个岗位投坏了。
    const outcome = logInfoMock.mock.calls.find(
      ([title, message]) => title === '岗位' && String(message).includes('旧凭据已失效'),
    )
    expect(outcome?.[1]).toMatch(/^暂缓 · /)
    expect(outcome?.[2]).toBe('info')
  })

  // 这个用例原来断言的是相反的行为：看到「您的环境存在异常」就立刻收工。那是 1.3.0 把它
  // 误判成账号风控留下的，也正是用户每投十几个就得手动点一次继续的原因。日志不足以证明
  // BOSS 为什么拒，所以这里只守住一件事：一次被拒不能判整轮死刑。
  it('does not end the run over a single environment-anomaly reply', async () => {
    jobListRef.value = [createJob('blocked-1'), createJob('blocked-2')]
    const before = vi.fn(async (_args: any, ctx: any) => {
      ctx.detailAttempted = true
      throw new JobDetailAccessError(
        '取岗位详情失败，已跳过该岗位：详情接口返回异常：您的环境存在异常.（code 37）',
        { code: 37, kind: 'platform-rejected' },
      )
    })
    createHandleMock.mockResolvedValue({ before: [before], after: [], retryGreeting: vi.fn() })

    const result = await useDeliver().jobListHandle()

    expect(result).not.toBe('terminalError')
    // 第二个岗位照常处理，不再被第一个的报错连坐。
    expect(before).toHaveBeenCalledTimes(2)
  })

  it('still gives ordinary detail failures three chances before stopping', async () => {
    // 单个岗位下线是常事，一次就收工会把整轮投递废掉。
    jobListRef.value = [createJob('gone-1'), createJob('ok-1')]
    const before = vi.fn(async (_args: any, ctx: any) => {
      ctx.detailAttempted = true
      throw new JobUnavailableError('取岗位详情失败，已跳过该岗位：详情接口返回异常：职位已关闭')
    })
    createHandleMock.mockResolvedValue({ before: [before], after: [], retryGreeting: vi.fn() })

    const result = await useDeliver().jobListHandle()

    expect(result).not.toBe('terminalError')
    expect(before).toHaveBeenCalledTimes(2)
  })

  it('paces a job whose detail request failed, not just the ones that succeeded', async () => {
    // 真机上详情开始连续失败之后，每个失败岗位都是零等待——6 个请求在 565 毫秒内打空了
    // 令牌桶。请求发出去了就该计时间，拿没拿到结果是 BOSS 那边的事，不改变我们发过请求。
    formData.delay.deliveryInterval = 20
    formData.delay.deliveryIntervalMax = 40
    delayMock.mockClear()
    const clock = { now: Date.now() }
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
    delayMock.mockImplementation(async (seconds: number) => {
      clock.now += seconds * 1000
    })
    jobListRef.value = [createJob('job-detail-failed')]
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async (_args: unknown, ctx: any) => {
          // 请求发出去了，但没拿到结果——detailFetched 停在 false。
          ctx.detailAttempted = true
          throw new JobUnavailableError('取岗位详情失败，已跳过该岗位：detail api failed')
        }),
      ],
      after: [],
      retryGreeting: vi.fn(),
    })
    try {
      await useDeliver().jobListHandle()
    } finally {
      nowSpy.mockRestore()
    }
    const waited = delayMock.mock.calls.reduce((sum, [seconds]) => sum + Number(seconds) * 1000, 0)
    expect(waited).toBeGreaterThan(0)
  })

  it('waits for persisted delivery logs before scanning pending greeting retries', async () => {
    let resolveHydrate!: (value: undefined) => void
    hydrateMock.mockReturnValueOnce(
      new Promise<undefined>((resolve) => {
        resolveHydrate = resolve
      }),
    )
    jobListRef.value = []
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })

    const running = useDeliver().jobListHandle()
    await Promise.resolve()

    expect(createHandleMock).not.toHaveBeenCalled()

    resolveHydrate(undefined)
    await expect(running).resolves.toBe('completed')
    expect(createHandleMock).toHaveBeenCalledTimes(1)
  })

  it('stops before greeting while preserving a confirmed communication', async () => {
    const job = createJob('job-stop-after-publish')
    jobListRef.value = [job]
    const after = vi.fn()
    createHandleMock.mockResolvedValue({
      before: [],
      after: [after],
      retryGreeting: vi.fn(),
    })
    sendPublishReqMock.mockImplementationOnce(
      async (_data: any, _unused: unknown, _retry: number, _extra: any, ctx: any) => {
        ctx.publish = { ok: true, attempts: 1, code: 0, message: 'Success' }
        common.deliverStop = true
      },
    )

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('stopped')
    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(after).not.toHaveBeenCalled()
    expect(statistics.todayData.success).toBe(1)
    expect(statistics.todayData.total).toBe(1)
    expect(job.status).toMatchObject({
      status: 'warn',
      msg: '已建立沟通，招呼语未完成，可从记录中继续',
    })
    expect(logFinishDeliveryMock).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({ name: '手动停止' }),
      expect.objectContaining({
        deliveryStage: '投递失败',
        state: '已停止',
        retryable: true,
        communicationCounted: true,
      }),
    )
  })

  it('does not spend a communication when the greeting cannot be generated', async () => {
    // 契约 §6：招呼语先于建立沟通。生成失败时这个岗位记为可重试失败，额度不动，继续下一个。
    jobListRef.value = [createJob('job-1'), createJob('job-2')]
    createHandleMock.mockResolvedValue({
      before: [
        vi.fn(async ({ data }: any) => {
          if (data.encryptJobId === 'job-1') {
            throw new GreetingGenerationError('后台AI响应格式异常（第2次：FORBIDDEN_CLAIM）')
          }
        }),
      ],
      after: [],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('completed')
    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(statistics.todayData.success).toBe(1)
    expect(logFinishDeliveryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(GreetingGenerationError),
      expect.objectContaining({ retryable: true, state: '失败' }),
    )
  })

  it('continues the page when greeting generation fails after publish succeeds', async () => {
    const first = createJob('job-1')
    const second = createJob('job-2')
    jobListRef.value = [first, second]
    createHandleMock.mockResolvedValue({
      after: [
        vi.fn(async ({ data }: any, ctx: any) => {
          if (data.encryptJobId === 'job-1') {
            ctx.greetingSend = { ok: false, type: 'ai', error: 'AI 502' }
            throw new GreetError('AI招呼语生成失败：502 Bad Gateway')
          }
          ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
          ctx.message = '招呼语已发送'
        }),
      ],
      before: [],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    const result = await deliver.jobListHandle()

    expect(result).toBe('completed')
    expect(common.deliverStop).toBe(false)
    expect(sendPublishReqMock).toHaveBeenCalledTimes(2)
    expect(statistics.todayData.success).toBe(2)
    expect(statistics.todayData.total).toBe(2)
    expect(logInfoMock).toHaveBeenCalledWith(
      '岗位处理',
      expect.stringContaining('当前页岗位处理结束：completed'),
    )
  })

  it('persists the confirmed communication before starting greeting work', async () => {
    let releaseGreeting!: () => void
    const afterPublish = vi.fn()
    const after = vi.fn(async (_payload: any, ctx: any) => {
      await new Promise<void>((resolve) => (releaseGreeting = resolve))
      ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
    })
    jobListRef.value = [createJob('job-persist-before-greeting')]
    createHandleMock.mockResolvedValue({
      before: [],
      afterPublish: [afterPublish],
      after: [after],
      retryGreeting: vi.fn(),
    })

    const running = useDeliver().jobListHandle()
    await vi.waitFor(() => expect(after).toHaveBeenCalledOnce())

    expect(afterPublish).toHaveBeenCalledOnce()
    expect(afterPublish.mock.invocationCallOrder[0]).toBeLessThan(after.mock.invocationCallOrder[0])
    expect(statistics.flush).toHaveBeenCalled()
    expect(flushMock).toHaveBeenCalled()
    expect(statistics.flush.mock.invocationCallOrder[0]).toBeLessThan(
      after.mock.invocationCallOrder[0],
    )
    expect(statistics.todayData.success).toBe(1)

    releaseGreeting()
    await expect(running).resolves.toBe('completed')
  })

  it('automatically resumes only the greeting stage after a refresh', async () => {
    const job = createJob('job-auto-greeting-resume')
    job.status.setStatus('warn', '已建立沟通，招呼语未完成')
    const context = {
      listData: job,
      communicationCounted: true,
      deliverySource: 'group',
      deliveryStage: '投递失败',
      failureStage: '正在打招呼',
      failureReason: '插件后台连接中断',
      greetingSend: { ok: false, type: 'ai' },
      publish: { ok: true, attempts: 1, phase: 'confirmed' },
      retryable: true,
    }
    logRecords.push({
      createdAt: Date.now(),
      data: context,
      job,
      state: 'danger',
      state_name: '投递失败',
      title: job.jobName,
    })
    statistics.todayData.success = 1
    statistics.todayData.total = 1
    jobListRef.value = []
    const retryGreeting = vi.fn(async (_payload: any, ctx: any) => {
      ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
    })
    createHandleMock.mockResolvedValue({ before: [], after: [], retryGreeting })

    await expect(useDeliver().jobListHandle()).resolves.toBe('completed')

    expect(retryGreeting).toHaveBeenCalledOnce()
    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(statistics.todayData.success).toBe(1)
    expect(statistics.todayData.total).toBe(1)
    expect(context.retryable).toBe(false)
  })

  it('does not offer automatic greeting retry when the send result is unknown', async () => {
    jobListRef.value = [createJob('job-greeting-result-unknown')]
    createHandleMock.mockResolvedValue({
      before: [],
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = {
            ok: false,
            type: 'ai',
            detail: { confirmed: false, resultUnknown: true },
          }
          throw new GreetError('招呼语发送结果不确定，请人工核对后再处理')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    await expect(useDeliver().jobListHandle()).resolves.toBe('completed')

    expect(logFinishDeliveryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: '打招呼出错' }),
      expect.objectContaining({
        retryable: false,
        greetingSend: expect.objectContaining({
          detail: expect.objectContaining({ resultUnknown: true }),
        }),
      }),
    )
  })

  it('applies batch rest to confirmed communications even when greeting later fails', async () => {
    formData.delay.batchSize = 1
    formData.delay.batchRestMinutes = 1
    jobListRef.value = [createJob('job-greeting-failed-at-rest-boundary')]
    createHandleMock.mockResolvedValue({
      before: [],
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = { ok: false, type: 'ai', error: 'send failed' }
          throw new GreetError('招呼语发送失败')
        }),
      ],
      retryGreeting: vi.fn(),
    })
    delayMock.mockImplementationOnce(async () => {
      common.deliverStop = true
    })

    await useDeliver().jobListHandle()

    expect(statistics.todayData.success).toBe(1)
    expect(delayMock).toHaveBeenCalledTimes(1)
    expect(delayMock).toHaveBeenCalledWith(expect.any(Number), expect.any(AbortSignal))
    expect(Number(delayMock.mock.calls[0]?.[0])).toBeGreaterThan(59)
  })

  it('does not enter batch rest after reaching the daily delivery limit', async () => {
    formData.delay.batchSize = 1
    formData.delay.batchRestMinutes = 1
    statistics.todayData.success = DAILY_DELIVERY_LIMIT - 1
    statistics.todayData.groupSuccess = DAILY_DELIVERY_LIMIT - 1
    jobListRef.value = [createJob('job-daily-limit')]
    createHandleMock.mockResolvedValue({
      before: [],
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
        }),
      ],
      retryGreeting: vi.fn(),
    })

    await expect(useDeliver().jobListHandle()).resolves.toBe('sourceLimit')

    expect(statistics.todayData.success).toBe(DAILY_DELIVERY_LIMIT)
    expect(delayMock).not.toHaveBeenCalled()
  })

  it('hands a rate limit up instead of sleeping and burning the next job', async () => {
    // 原来的反应是「等 30 秒、单岗位加 3 秒、接着投下一个」。被限流说明这一段行为已经
    // 被判定成异常，30 秒后接着投等于拿后面的岗位去验证同一个判定。
    //
    // 单个岗位不知道今天已经命中过几次，所以它只负责把岗位留在待处理并交出信号，
    // 退多久、要不要今天收工由上层决定。
    const job = createJob('job-rate-limit')
    jobListRef.value = [job]
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })
    sendPublishReqMock.mockRejectedValueOnce(new RateLimitError('操作过于频繁'))

    await expect(useDeliver().jobListHandle()).resolves.toBe('rateLimited')

    expect(job.status.status).toBe('wait')
    expect(common.deliverStop).toBe(true)
    // 不该在这一层自己睡一个固定的冷却。
    const longSleeps = delayMock.mock.calls.filter(([seconds]) => Number(seconds) >= 30)
    expect(longSleeps).toHaveLength(0)
  })

  it('does not mutate the delivery configuration when a rate limit hits', async () => {
    // 退避是运行时行为。运行配置快照是冻结的，写回去会直接抛错；
    // 无快照时写 live store 又会让界面显示一个从未持久化的值。
    formData.delay.deliveryInterval = 30
    formData.delay.deliveryIntervalMax = 60
    const clock = { now: Date.now() }
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now)
    delayMock.mockImplementation(async (seconds: number) => {
      clock.now += seconds * 1000
    })
    jobListRef.value = [createJob('job-rate-limit-config')]
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })
    sendPublishReqMock.mockRejectedValueOnce(new RateLimitError('操作过于频繁'))

    await useDeliver().jobListHandle()

    expect(formData.delay.deliveryInterval).toBe(30)
    expect(formData.delay.deliveryIntervalMax).toBe(60)
  })

  it('pauses when the AI provider fails before publishing', async () => {
    const job = createJob('job-ai-provider-error')
    jobListRef.value = [job]
    createHandleMock.mockResolvedValue({
      after: [],
      before: [
        vi.fn(async () => {
          throw new AIProviderError('模型服务不可用')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()

    // 暂停而不是终止：模型是能修好的，检查点留着，点「继续」接着原位置跑。
    await expect(deliver.jobListHandle()).resolves.toBe('aiUnavailable')
    expect(deliver.terminalError).toBe('模型服务不可用')
    expect(common.deliverStop).toBe(true)
    expect(sendPublishReqMock).not.toHaveBeenCalled()
  })

  it('treats communication as successful with zero text when both greeting modes are disabled', async () => {
    formData.aiGreeting.enable = false
    formData.customGreeting.enable = false
    jobListRef.value = [createJob('job-no-text')]
    createHandleMock.mockResolvedValue({
      after: [],
      before: [],
      retryGreeting: vi.fn(),
    })

    const result = await useDeliver().jobListHandle()

    expect(result).toBe('completed')
    expect(statistics.todayData.success).toBe(1)
    expect(statistics.todayData.total).toBe(1)
    expect(sendPublishReqMock).toHaveBeenCalledOnce()
    expect(logFinishDeliveryMock).toHaveBeenCalledWith(
      expect.anything(),
      null,
      expect.objectContaining({ deliveryStage: '投递成功', state: '成功' }),
      undefined,
    )
  })

  it('keeps successful jobs successful when runtime state persistence hits a provider heartbeat timeout', async () => {
    const first = createJob('job-1')
    const second = createJob('job-2')
    jobListRef.value = [first, second]
    statistics.flush.mockRejectedValueOnce(
      new Error('Provider unavailable: heartbeat check timeout 30000ms.'),
    )
    createHandleMock.mockResolvedValue({
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
          ctx.message = '招呼语已发送'
        }),
      ],
      before: [],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    const result = await deliver.jobListHandle()

    expect(result).toBe('completed')
    expect(common.deliverStop).toBe(false)
    expect(first.status.status).toBe('success')
    expect(second.status.status).toBe('success')
    expect(statistics.todayData.success).toBe(2)
    expect(statistics.todayData.total).toBe(2)
    expect(logFinishDeliveryMock).toHaveBeenCalledTimes(2)
    expect(logTouchDeliveryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        trace: expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining('统计保存失败'),
            stage: '运行状态保存',
            status: 'warning',
          }),
        ]),
      }),
    )
  })

  it('propagates provider heartbeat failures to the batch retry layer', async () => {
    const first = createJob('job-1')
    jobListRef.value = [first]
    createHandleMock.mockResolvedValue({
      after: [],
      before: [
        vi.fn(async () => {
          throw new Error('Provider unavailable: heartbeat check timeout 30000ms.')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()

    await expect(deliver.jobListHandle()).rejects.toThrow(
      'Provider unavailable: heartbeat check timeout 30000ms.',
    )
    expect(common.deliverStop).toBe(false)
    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(statistics.todayData.total).toBe(0)
    expect(logTouchDeliveryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        failureReason: 'Provider unavailable: heartbeat check timeout 30000ms.',
        retryable: true,
      }),
    )
  })

  it('keeps total aligned when the heartbeat fails after communication is confirmed', async () => {
    const first = createJob('job-heartbeat-after-publish')
    jobListRef.value = [first]
    createHandleMock.mockResolvedValue({
      before: [],
      after: [
        vi.fn(async () => {
          throw new Error('Provider unavailable: heartbeat check timeout 30000ms.')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    await expect(useDeliver().jobListHandle()).rejects.toThrow('heartbeat check timeout')

    expect(statistics.todayData.success).toBe(1)
    expect(statistics.todayData.total).toBe(1)
  })

  it('restores the heartbeat-interrupted job so the next batch call retries that job', async () => {
    const first = createJob('job-1')
    jobListRef.value = [first]
    const before = vi
      .fn()
      .mockRejectedValueOnce(new Error('Provider unavailable: heartbeat check timeout 30000ms.'))
      .mockResolvedValue(undefined)
    createHandleMock.mockResolvedValue({
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
        }),
      ],
      before: [before],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()

    await expect(deliver.jobListHandle()).rejects.toThrow('heartbeat check timeout')
    expect(first.status.status).toBe('wait')

    await expect(deliver.jobListHandle()).resolves.toBe('completed')
    expect(before).toHaveBeenCalledTimes(2)
    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(statistics.todayData.success).toBe(1)
  })

  it('requires manual verification when publish was sent but its result is unknown', async () => {
    const first = createJob('job-unknown-publish')
    jobListRef.value = [first]
    sendPublishReqMock.mockImplementationOnce(
      async (_data: any, _unused: unknown, _retry: number, _extra: any, ctx: any) => {
        ctx.publish = { ok: false, attempts: 1, phase: 'unknown' }
        throw new Error('Provider unavailable: heartbeat check timeout 30000ms.')
      },
    )
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })

    const deliver = useDeliver()

    await expect(deliver.jobListHandle()).rejects.toThrow('heartbeat check timeout')
    await expect(deliver.jobListHandle()).resolves.toBe('completed')

    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(first.status.status).toBe('warn')
    expect(statistics.todayData.success).toBe(1)
    expect(statistics.todayData.groupSuccess).toBe(1)
  })

  it('keeps a non-heartbeat unconfirmed publish warning out of the retry queue', async () => {
    const first = createJob('job-network-unknown')
    jobListRef.value = [first]
    sendPublishReqMock.mockImplementationOnce(
      async (_data: any, _unused: unknown, _retry: number, _extra: any, ctx: any) => {
        ctx.publish = { ok: false, attempts: 1, phase: 'unknown' }
        throw new Error('Network Error: request timed out')
      },
    )
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })

    const deliver = useDeliver()

    await expect(deliver.jobListHandle()).resolves.toBe('completed')
    await expect(deliver.jobListHandle()).resolves.toBe('completed')

    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(first.status.status).toBe('warn')
    expect(statistics.todayData.success).toBe(1)
    expect(statistics.todayData.groupSuccess).toBe(1)
  })

  it('stops before another publish when an unknown request consumes the daily remainder', async () => {
    statistics.todayData.success = DAILY_DELIVERY_LIMIT - 1
    statistics.todayData.groupSuccess = DAILY_DELIVERY_LIMIT - 1
    const first = createJob('job-network-unknown-at-limit')
    const second = createJob('job-must-not-publish')
    jobListRef.value = [first, second]
    sendPublishReqMock.mockImplementationOnce(
      async (_data: any, _unused: unknown, _retry: number, _extra: any, ctx: any) => {
        ctx.publish = { ok: false, attempts: 1, phase: 'unknown' }
        throw new Error('Network Error: request timed out')
      },
    )
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })

    await expect(useDeliver().jobListHandle()).resolves.toBe('sourceLimit')

    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(statistics.todayData.success).toBe(DAILY_DELIVERY_LIMIT)
    expect(statistics.todayData.groupSuccess).toBe(DAILY_DELIVERY_LIMIT)
    expect(first.status.status).toBe('warn')
    expect(second.status.status).toBe('wait')
  })

  it('leaves an already filtered job alone instead of resetting it to wait', async () => {
    // 批次开头会把状态归一到 wait。filtered 原本落在 default 分支被一起重置，
    // 于是刚判掉的岗位马上又变回待处理：它不走投递节奏，下一轮立刻再判一次，
    // 循环空转，统计里的「处理」按次累加一路虚涨。
    const filtered = createJob('job-filtered')
    filtered.status.setStatus('filtered', '已过滤')
    jobListRef.value = [filtered]
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })

    const deliver = useDeliver()
    await expect(deliver.jobListHandle()).resolves.toBe('completed')

    expect(filtered.status.status).toBe('filtered')
    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(statistics.todayData.total).toBe(0)
  })

  it('counts a definitive publish rejection once in the daily processed totals', async () => {
    const rejected = createJob('job-publish-rejected')
    jobListRef.value = [rejected]
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })
    sendPublishReqMock.mockRejectedValueOnce(new PublishError('岗位已被平台拒绝'))

    await expect(useDeliver().jobListHandle()).resolves.toBe('completed')

    expect(statistics.todayData.total).toBe(1)
    expect(statistics.todayData.groupTotal).toBe(1)
    expect(statistics.todayData.searchTotal).toBe(0)
    expect(rejected.status.status).toBe('error')
    expect(logFinishDeliveryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ name: '投递出错' }),
      expect.objectContaining({ retryable: true }),
    )
  })

  it('marks a persisted running job for manual verification instead of publishing it again', async () => {
    const interrupted = createJob('job-running')
    interrupted.status.setStatus('running', '正在建立沟通')
    jobListRef.value = [interrupted]
    createHandleMock.mockResolvedValue({ after: [], before: [], retryGreeting: vi.fn() })

    const deliver = useDeliver()
    await expect(deliver.jobListHandle()).resolves.toBe('completed')

    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(interrupted.status.status).toBe('warn')
    expect(interrupted.status.msg).toContain('需核对')
  })

  it('does not apply the full human-like pace delay to locally filtered jobs', async () => {
    const first = createJob('job-1')
    const second = createJob('job-2')
    jobListRef.value = [first, second]
    formData.delay.deliveryInterval = 30
    formData.delay.deliveryIntervalMax = 60
    delayMock.mockImplementation(async () => {
      throw new Error('filtered jobs should not enter full pace delay')
    })
    createHandleMock.mockResolvedValue({
      after: [],
      before: [
        vi.fn(async () => {
          throw new JobTitleError('岗位名不是产品岗')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    const result = await deliver.jobListHandle()

    expect(result).toBe('completed')
    expect(sendPublishReqMock).not.toHaveBeenCalled()
    expect(statistics.todayData.success).toBe(0)
    expect(statistics.todayData.total).toBe(2)
    expect(statistics.todayData.groupTotal).toBe(2)
    expect(statistics.todayData.groupFiltered).toBe(2)
    expect(statistics.todayData.searchTotal).toBe(0)
    expect(statistics.todayData.searchFiltered).toBe(0)
    expect(delayMock).not.toHaveBeenCalled()
    expect(first.status).toMatchObject({ status: 'filtered', msg: '已过滤' })
    expect(second.status).toMatchObject({ status: 'filtered', msg: '已过滤' })
    expect(logFinishDeliveryMock).toHaveBeenCalledTimes(2)
    for (const call of logFinishDeliveryMock.mock.calls) {
      expect(call[2]).toMatchObject({
        deliveryStage: '已过滤',
        failureStage: 'JD筛选中',
        retryable: false,
        state: '过滤',
      })
    }
    expect(logInfoMock).toHaveBeenCalledWith(
      '岗位处理',
      expect.stringContaining('当前页岗位处理结束：completed'),
    )
  })

  it('does not stop the page when the current source reaches its ratio target before the daily limit', async () => {
    const first = createJob('job-1')
    jobListRef.value = [first]
    statistics.todayData.success = 58
    statistics.todayData.groupSuccess = 20
    statistics.todayData.searchSuccess = 38
    createHandleMock.mockResolvedValue({
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
          ctx.message = '招呼语已发送'
        }),
      ],
      before: [],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    const result = await deliver.jobListHandle()

    expect(result).toBe('completed')
    expect(statistics.todayData.success).toBe(59)
    expect(statistics.todayData.groupSuccess).toBe(21)
    expect(logInfoMock).not.toHaveBeenCalledWith(
      '岗位处理',
      expect.stringContaining('当前页处理触发来源额度上限'),
    )
  })

  it('processes an explicit mixed-source batch without relying on the current page list', async () => {
    const groupJob = createJob('group-1')
    const searchJob = createJob('search-1')
    jobListRef.value = []
    createHandleMock.mockResolvedValue({
      after: [
        vi.fn(async (_payload: any, ctx: any) => {
          ctx.greetingSend = { ok: true, type: 'ai', messageCount: 3 }
          ctx.message = '招呼语已发送'
        }),
      ],
      before: [],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    const result = await deliver.jobListHandle([
      { source: 'group', item: groupJob as any },
      { source: 'search', item: searchJob as any },
    ])

    expect(result).toBe('completed')
    expect(statistics.todayData.success).toBe(2)
    expect(statistics.todayData.groupSuccess).toBe(1)
    expect(statistics.todayData.searchSuccess).toBe(1)
    expect(statistics.todayData.groupTotal).toBe(1)
    expect(statistics.todayData.searchTotal).toBe(1)
    expect(logStartDeliveryMock.mock.calls[0]?.[1].deliverySource).toBe('group')
    expect(logStartDeliveryMock.mock.calls[0]?.[1].deliverySourceName).toBe('AI 产品经理')
    expect(logStartDeliveryMock.mock.calls[1]?.[1].deliverySource).toBe('search')
    expect(logStartDeliveryMock.mock.calls[1]?.[1].deliverySourceName).toBe('搜索')
  })

  it('disables manual retry after three failed attempts', async () => {
    const job = createJob('job-retry-limit')
    const record = {
      data: {
        deliverySource: 'group',
        listData: job,
        retryable: true,
      },
      job,
    } as any
    const retryStep = vi.fn(async () => {
      throw new AIProviderError('模型服务不可用')
    })
    createHandleMock.mockResolvedValue({
      after: [],
      before: [retryStep],
      retryGreeting: vi.fn(),
    })
    const deliver = useDeliver()

    await deliver.retryRecord(record)
    await deliver.retryRecord(record)
    await deliver.retryRecord(record)
    await deliver.retryRecord(record)

    expect(retryStep).toHaveBeenCalledTimes(3)
    expect(record.data).toMatchObject({
      retryAttempts: 3,
      maxRetryAttempts: 3,
      retryable: false,
    })
    expect((job as typeof job & { retryAttempts?: number }).retryAttempts).toBe(3)
    expect(job.status).toMatchObject({
      status: 'error',
      msg: '已达到 3 次重试上限',
    })
  })
})

describe('an AI request that failed', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    common.deliverLock = false
    common.deliverStop = false
    statistics.todayData.date = '2026-07-07'
    statistics.todayData.success = 0
    statistics.todayData.total = 0
    formData.delay.deliveryInterval = 0
    formData.delay.deliveryIntervalMax = 0
    delayMock.mockImplementation(async () => undefined)
    hydrateMock.mockResolvedValue(undefined)
    logStartDeliveryMock.mockImplementation((job: any, data: any) => ({
      createdAt: Date.now(),
      job,
      data,
    }))
  })

  it('pauses immediately instead of trying the next job', async () => {
    // 一个岗位的 AI 请求失败就说明 AI 有问题，再拿后面的岗位去试结果一样，
    // 只会把它们一并废掉。
    jobListRef.value = [createJob('job-1'), createJob('job-2'), createJob('job-3')]
    createHandleMock.mockResolvedValue({
      after: [],
      before: [
        vi.fn(async () => {
          throw new AIProviderError('AI请求失败，状态码: 400')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    await expect(deliver.jobListHandle()).resolves.toBe('aiUnavailable')

    expect(common.deliverStop).toBe(true)
    expect(sendPublishReqMock).not.toHaveBeenCalled()
  })

  it('leaves the job deliverable so 继续 picks it up again', async () => {
    // 岗位不该为一次 AI 故障买单：暂停保留了检查点，它应该还在待处理里。
    const job = createJob('job-1')
    jobListRef.value = [job]
    createHandleMock.mockResolvedValue({
      after: [],
      before: [
        vi.fn(async () => {
          throw new AIProviderError('AI请求失败，状态码: 400')
        }),
      ],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    await deliver.jobListHandle()

    expect(job.status.status).toBe('wait')
    // 日志不能写「失败」：岗位放回了待处理，继续后会重新处理。
    const outcome = logInfoMock.mock.calls.find(([stage]) => stage === '岗位')
    expect(outcome?.[1]).toMatch(/^暂停 · .*岗位已放回待处理/)
    expect(outcome?.[2]).toBe('warning')
  })
})

describe('an AI failure after communication was established', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    common.deliverLock = false
    common.deliverStop = false
    statistics.todayData.date = '2026-07-07'
    statistics.todayData.success = 0
    statistics.todayData.total = 0
    formData.delay.deliveryInterval = 0
    formData.delay.deliveryIntervalMax = 0
    delayMock.mockImplementation(async () => undefined)
    hydrateMock.mockResolvedValue(undefined)
    logStartDeliveryMock.mockImplementation((job: any, data: any) => ({
      createdAt: Date.now(),
      job,
      data,
    }))
  })

  it('does not put the job back in the queue once the boss has been contacted', async () => {
    // 招呼语在建立沟通之后生成。此时把岗位放回待处理，点「继续」会让它从头再跑一遍，
    // 对同一个 boss 重复建立沟通，今日额度也会重复计一次。
    const job = createJob('job-1')
    jobListRef.value = [job]
    createHandleMock.mockResolvedValue({
      after: [
        vi.fn(async () => {
          throw new AIProviderError('AI招呼语返回空内容')
        }),
      ],
      before: [],
      retryGreeting: vi.fn(),
    })

    const deliver = useDeliver()
    await expect(deliver.jobListHandle()).resolves.toBe('aiUnavailable')

    expect(sendPublishReqMock).toHaveBeenCalledTimes(1)
    expect(job.status.status).not.toBe('wait')
    expect(job.status.msg).toContain('已建立沟通')
  })
})
