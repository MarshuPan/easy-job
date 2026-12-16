import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { expect, it, vi } from 'vitest'

import { ConfigService } from '@/background/configService'
import { createDefaultStoredConfigState, createDefaultDeliverySettings } from '@/config/defaults'
import Ui from '@/pages/zhipin/components/Ui.vue'
import { useConf } from '@/stores/conf'

const { api, readExpectations } = vi.hoisted(() => ({
  api: {
    configRuntime: vi.fn(),
    configRuntimeSave: vi.fn(),
    localDiagnosticAppend: vi.fn(),
    storageGet: vi.fn(),
  },
  readExpectations: vi.fn(),
}))
vi.mock('@/message', () => ({
  counter: api,
  onConfigRevisionChanged: vi.fn(),
  probeExtensionRuntimeHealth: vi.fn(),
}))
vi.mock('@/stores/user', () => ({
  useUser: () => ({
    getUserId: () => 'test',
    initUser: vi.fn(),
    getUserResumeData: readExpectations,
  }),
}))
vi.mock('@/stores/log', () => ({ useLog: () => ({ info: vi.fn(), setAccountScope: vi.fn() }) }))
vi.mock('@/stores/jobs', () => ({
  jobList: { setAccountScope: vi.fn(), setConfigScope: vi.fn(), initJobList: vi.fn() },
}))
vi.mock('@/composables/useStatistics', () => ({
  useStatistics: () => ({ setAccountScope: vi.fn() }),
}))
vi.mock('@/composables/useCommon', () => ({ useCommon: () => ({ deliverLock: false }) }))
vi.mock('@/pages/zhipin/hooks/usePager', () => ({ usePager: () => ({ initPager: vi.fn() }) }))
vi.mock('@/pages/zhipin/components/OperationPanel.vue', () => ({
  default: { template: '<span />' },
}))
vi.mock('@/pages/zhipin/components/RuntimeSettingsDrawer.vue', () => ({
  default: { template: '<span />' },
}))
vi.mock('@/pages/zhipin/components/DeliveryRecords.vue', () => ({
  default: { template: '<span />' },
}))
vi.mock('@/pages/zhipin/components/Logs.vue', () => ({ default: { template: '<span />' } }))
vi.mock('@/utils/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() } }))

it('keeps saved search rules when the user opens job rules before account configuration arrives', async () => {
  setActivePinia(createPinia())
  const state = createDefaultStoredConfigState(),
    settings = createDefaultDeliverySettings()
  state.accountSettings.test = settings
  settings.jobRules.search = {
    ...settings.jobRules.search,
    directions: ['sample'],
    city: '101010100',
    salary: '405',
  }
  settings.jobRules.sources.expectationsInitialized = true
  settings.jobRules.sources.recommendEnabled = false
  settings.jobRules.sources.enabledExpectations = [
    { id: '101', positionName: '测试岗', locationName: '测试地点', salaryDesc: '10-20K' },
  ]
  readExpectations.mockResolvedValue({
    expectList: settings.jobRules.sources.enabledExpectations.map((item) => ({
      ...item,
      positionType: 0,
    })),
  })
  let saved = structuredClone(state)
  const service = new ConfigService({
    read: async () => structuredClone(saved),
    write: async (v) => {
      saved = structuredClone(v)
    },
  })
  let release!: () => void
  const pending = new Promise<void>((resolve) => {
    release = resolve
  })
  api.configRuntime.mockImplementation(async (uid: string) => {
    await pending
    return service.getPublicRuntimeConfig(uid)
  })
  api.configRuntimeSave.mockImplementation(service.savePublicRuntimeConfig.bind(service))
  const conf = useConf()
  const panel = shallowMount(Ui, {
    props: { logoUrl: '', personalUrl: '' },
    global: { stubs: { Config: false } },
  })
  try {
    await flushPromises()
    expect(api.configRuntime).toHaveBeenCalledWith('test')
    await panel.get('.agent-delivery-launcher').trigger('click')
    await panel.get('[aria-label="岗位规则"]').trigger('click')
    await flushPromises()
    expect(api.configRuntimeSave).not.toHaveBeenCalled()
    expect(readExpectations).not.toHaveBeenCalled()
    release()
    await flushPromises()
    expect(conf.isLoaded).toBe(true)
    expect(readExpectations).toHaveBeenCalledOnce()
    expect(conf.formData.searchConditions).toMatchObject(settings.jobRules.search)
    expect(conf.formData.jobSources.recommendEnabled).toBe(false)
    expect(saved).toEqual(state)
    expect(api.configRuntimeSave).not.toHaveBeenCalled()
  } finally {
    release()
    panel.unmount()
  }
})
