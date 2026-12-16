import { browser, defineBackground } from '#imports'
import { startBatchRestWake } from '@/background/batchRestWake'
import { flushLocalDiagnosticQueue } from '@/background/localDiagnosticSink'
import { startPendingGreetingWake } from '@/background/pendingGreetingWake'
import { ProvideBackgroundAdapter, provideBackgroundCounter } from '@/message/background'

export default defineBackground({
  // type: 'module',
  main() {
    provideBackgroundCounter(new ProvideBackgroundAdapter())
    startPendingGreetingWake()
    startBatchRestWake()
    void flushLocalDiagnosticQueue()
    browser.alarms.create('agent-delivery-local-log-flush', { periodInMinutes: 1 })
    browser.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === 'agent-delivery-local-log-flush') void flushLocalDiagnosticQueue()
    })
  },
})
