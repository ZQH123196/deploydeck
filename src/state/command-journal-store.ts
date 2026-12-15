import { CommandRecordSchema, type CommandRecord } from '../domain/command-journal.js'
import type { StateStore } from './ports.js'

/**
 * 命令记录的落点。
 *
 * 判据：一行一条记录，只追加不重写。写前按 schema 校验，形状不对即抛错，不写半条。
 */
export const COMMANDS_FILE = 'commands.jsonl'

export interface CommandJournalStore {
  append(record: CommandRecord): Promise<void>
}

export function createCommandJournalStore(store: StateStore): CommandJournalStore {
  return {
    append: async (record) => {
      const parsed = CommandRecordSchema.parse(record)
      await store.appendJsonLine(COMMANDS_FILE, parsed)
    },
  }
}
