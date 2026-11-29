import { ActionRecordSchema, type ActionRecord } from '../domain/action.js'
import type { StateStore } from './ports.js'

/**
 * 动作记录的落点。
 *
 * 判据：一行一个动作，只追加不重写。与 `ledger.jsonl` 同样对待：
 * 它记的是「发生过什么」，不是可改写的状态。
 */
export const ACTIONS_FILE = 'actions.jsonl'

export interface ActionStore {
  /** 追加一行。写前按 schema 校验，形状不对即抛错，不写半条。 */
  append(record: ActionRecord): Promise<void>
}

export function createActionStore(store: StateStore): ActionStore {
  return {
    append: async (record) => {
      const parsed = ActionRecordSchema.parse(record)
      await store.appendJsonLine(ACTIONS_FILE, parsed)
    },
  }
}
