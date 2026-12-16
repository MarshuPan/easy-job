import type { MyJobListData } from '@/stores/jobs'
import type { logData } from '@/stores/log'

export interface StepArgs {
  data: MyJobListData
  saveGreetingProgress?: () => Promise<void>
  confirmOwner?: () => Promise<boolean>
}

export type Pipeline = Array<Step | Pipeline>
export type Handler = (args: StepArgs, ctx: logData) => Promise<void>
export type Step =
  | undefined
  | Handler
  | {
      fn?: Handler
      after?: Handler
      afterPublish?: Handler
    }
export type StepFactory = () => Step
