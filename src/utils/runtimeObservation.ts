import { counter } from '@/message'
import { useUser } from '@/stores/user'

import { getCurrentAppVersion } from './extensionRuntimeHealth'
import { createGreetingId } from './greetingFeedback'
import { getErrorMessage } from './providerHealth'

type InitializationResult =
  | {
      stage: 'runtime' | 'account' | 'config' | 'jobs' | 'pager'
      status: 'failed'
      error: unknown
      code?: string
    }
  | { stage: 'config' | 'pager'; status: 'ready'; configRevision?: number }

// 账号日志本身也可能加载失败。启动诊断直接走页面心跳的通道，不能等待投递日志就绪。
export async function reportPageInitialization(
  result: InitializationResult,
  startedAt: number,
  accountUid?: string | number,
) {
  try {
    const at = Date.now()
    const uid = accountUid == null ? undefined : String(accountUid)
    const withoutUid = (text?: string) => (uid ? text?.replaceAll(uid, '[account]') : text)
    const detail =
      result.status === 'failed'
        ? {
            code: result.code,
            error: withoutUid(getErrorMessage(result.error)),
            stack: result.error instanceof Error ? withoutUid(result.error.stack) : undefined,
          }
        : { configRevision: result.configRevision }
    await counter.localDiagnosticAppend({
      stream: 'logs',
      event: 'runtime.initialization',
      accountUid: uid,
      at,
      data: {
        stage: result.stage,
        status: result.status,
        elapsedMs: at - startedAt,
        route: location.pathname,
        version: getCurrentAppVersion(),
        ...detail,
      },
    })
  } catch {
    // 通信桥失效时，仍由页面报告原始启动失败。
  }
}

export function startRuntimeObservation() {
  const pageSessionId = createGreetingId()
  let sequence = 0
  let lastAt = Date.now()
  const emit = (reason: string) => {
    let uid: string | number | null | undefined
    try {
      uid = useUser().getUserId()
    } catch {
      uid = undefined
    }
    if (typeof counter.localDiagnosticAppend !== 'function') return
    const accountKnown = uid != null && String(uid).length > 0
    const now = Date.now()
    void counter
      .localDiagnosticAppend({
        stream: 'logs',
        event: 'runtime.page-health',
        accountUid: accountKnown ? String(uid) : undefined,
        at: now,
        data: {
          pageSessionId,
          sequence: ++sequence,
          reason,
          route: location.pathname,
          visibility: document.visibilityState,
          online: navigator.onLine,
          elapsedSinceLastMs: now - lastAt,
          version: getCurrentAppVersion(),
          accountKnown,
        },
      })
      .catch(() => undefined)
    lastAt = now
  }
  const listeners: Array<[EventTarget, string, EventListener]> = []
  for (const [target, types] of [
    [document, ['visibilitychange', 'freeze', 'resume']],
    [window, ['pagehide', 'pageshow', 'online', 'offline']],
  ] as const) {
    for (const type of types) {
      const listener = () => emit(type)
      target.addEventListener(type, listener)
      listeners.push([target, type, listener])
    }
  }
  const timer = window.setInterval(() => emit('heartbeat'), 30_000)
  emit('started')
  return () => {
    window.clearInterval(timer)
    for (const [target, type, listener] of listeners) target.removeEventListener(type, listener)
  }
}
