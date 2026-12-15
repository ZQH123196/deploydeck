import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { CommandPage, CommandRecord } from '../domain/command-journal.js'
import { DeploydeckError } from '../errors.js'
import {
  COMMANDS_FILE,
  createCommandJournalStore,
} from '../state/command-journal-store.js'
import { createStateStore } from '../state/store.js'
import {
  createCommandJournal,
  redactArgv,
  REDACTED_VALUE,
  type CommandJournal,
  type CommandOutcomeHint,
} from './command-journal.js'

const START_ISO = '2026-01-01T10:00:00+08:00'

interface Fixture {
  readonly journal: CommandJournal
  readonly commandsPath: string
  /** 把假时钟往后拨。 */
  advance(milliseconds: number): void
  /** 读回全部记录。 */
  records(): Promise<CommandRecord[]>
}

const temporaryParents: string[] = []

afterEach(async () => {
  while (temporaryParents.length > 0) {
    const parent = temporaryParents.pop()
    if (parent !== undefined) {
      await rm(parent, { recursive: true, force: true })
    }
  }
})

async function createFixture(options: {
  readonly page?: () => CommandPage | null
  readonly outcomeHint?: () => CommandOutcomeHint | null
} = {}): Promise<Fixture> {
  const baseDirectory = join(process.cwd(), '.tmp')
  await mkdir(baseDirectory, { recursive: true })
  const parent = await mkdtemp(join(baseDirectory, 'command-journal-spec-'))
  temporaryParents.push(parent)
  const stateDir = join(parent, 'state')
  const store = createStateStore({
    stateDir,
    configDir: join(parent, 'config'),
    lockTimeoutMs: 2000,
    lockRetryIntervalMs: 2,
  })

  let nowMs = Date.parse(START_ISO)
  const journal = createCommandJournal({
    store: createCommandJournalStore(store),
    now: () => nowMs,
    origin: 'cli',
    page: options.page ?? (() => null),
    pid: 4321,
    idFactory: () => 'record-1',
    ...(options.outcomeHint === undefined ? {} : { outcomeHint: options.outcomeHint }),
  })

  const commandsPath = join(stateDir, COMMANDS_FILE)
  return {
    journal,
    commandsPath,
    advance: (milliseconds) => {
      nowMs += milliseconds
    },
    records: async () => {
      const text = await readFile(commandsPath, 'utf8')
      return text
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as CommandRecord)
    },
  }
}

describe('命令记录：开始行', () => {
  it('执行前先落盘：命令名、完整参数、发起方与页面都在', async () => {
    // Arrange
    const fixture = await createFixture({
      page: () => ({ targetId: 'PAGE-1', url: 'https://www.autodl.com/console/instance/list' }),
    })

    // Act
    await fixture.journal.begin({
      command: 'status',
      argv: ['status', '--instance', 'af9c-1'],
      cwd: '/work',
    })

    // Assert：begin 返回时文件里已经有记录，命令还没跑。
    const [record] = await fixture.records()
    expect(record).toEqual({
      phase: 'start',
      id: 'record-1',
      at: '2026-01-01T10:00:00.000+08:00',
      command: 'status',
      argv: ['status', '--instance', 'af9c-1'],
      origin: 'cli',
      cwd: '/work',
      pid: 4321,
      page: { targetId: 'PAGE-1', url: 'https://www.autodl.com/console/instance/list' },
    })
  })
})

describe('命令记录：结束行', () => {
  it('成功：结论为 succeeded，耗时为两次取钟之差', async () => {
    // Arrange
    const fixture = await createFixture()
    await fixture.journal.begin({ command: 'status', argv: ['status'], cwd: '/work' })

    // Act
    fixture.advance(1500)
    await fixture.journal.finish({ exitCode: 0 })

    // Assert
    const [, end] = await fixture.records()
    expect(end).toMatchObject({
      phase: 'end',
      id: 'record-1',
      command: 'status',
      durationMs: 1500,
      exitCode: 0,
      outcome: 'succeeded',
      errorCode: null,
      detail: null,
      page: null,
    })
  })

  it('业务失败：记错误码与消息', async () => {
    // Arrange
    const fixture = await createFixture()
    await fixture.journal.begin({ command: 'shell', argv: ['shell'], cwd: '/work' })

    // Act
    await fixture.journal.finish({
      exitCode: 1,
      error: new DeploydeckError('SHELL_FAILED', '远端退出码 3', 1),
    })

    // Assert
    const [, end] = await fixture.records()
    expect(end).toMatchObject({
      exitCode: 1,
      outcome: 'failed',
      errorCode: 'SHELL_FAILED',
      detail: '远端退出码 3',
    })
  })

  it('需要人工：退出码 2 记成 human-required', async () => {
    // Arrange
    const fixture = await createFixture()
    await fixture.journal.begin({ command: 'login', argv: ['login'], cwd: '/work' })

    // Act
    await fixture.journal.finish({
      exitCode: 2,
      error: new DeploydeckError('LOGIN_REQUIRED', '控制台未登录', 2),
    })

    // Assert
    const [, end] = await fixture.records()
    expect(end).toMatchObject({ outcome: 'human-required', errorCode: 'LOGIN_REQUIRED' })
  })

  it('未预料的异常：单独记成 crashed', async () => {
    // Arrange
    const fixture = await createFixture()
    await fixture.journal.begin({ command: 'status', argv: ['status'], cwd: '/work' })

    // Act
    await fixture.journal.finish({ exitCode: 1, error: new Error('读文件失败') })

    // Assert
    const [, end] = await fixture.records()
    expect(end).toMatchObject({ outcome: 'crashed', errorCode: null, detail: '读文件失败' })
  })

  it('服务给了中止结论：以它为准，不看退出码', async () => {
    // Arrange：超时落在两条命令之间时命令可能已正常收尾，退出码仍是 0。
    const fixture = await createFixture({
      outcomeHint: () => ({ outcome: 'timeout', detail: 'power 已运行超过 5 分钟。' }),
    })
    await fixture.journal.begin({ command: 'power', argv: ['power'], cwd: '/work' })

    // Act
    await fixture.journal.finish({ exitCode: 0 })

    // Assert
    const [, end] = await fixture.records()
    expect(end).toMatchObject({
      outcome: 'timeout',
      detail: 'power 已运行超过 5 分钟。',
    })
  })

  it('命令补的字段进结束行：远端退出码与开机形态', async () => {
    // Arrange
    const fixture = await createFixture()
    await fixture.journal.begin({ command: 'shell', argv: ['shell'], cwd: '/work' })

    // Act
    fixture.journal.note({ remoteExitCode: 0 })
    fixture.journal.note({ powerOnMode: 'no-gpu' })
    await fixture.journal.finish({ exitCode: 0 })

    // Assert
    const [, end] = await fixture.records()
    expect(end).toMatchObject({ remoteExitCode: 0, powerOnMode: 'no-gpu' })
  })
})

describe('命令记录：配对', () => {
  it('没有开始行就收尾即抛错', async () => {
    const fixture = await createFixture()

    await expect(fixture.journal.finish({ exitCode: 0 })).rejects.toThrow('没有开始行')
  })

  it('上一条没有收尾时再开始即抛错', async () => {
    const fixture = await createFixture()
    await fixture.journal.begin({ command: 'status', argv: ['status'], cwd: '/work' })

    await expect(
      fixture.journal.begin({ command: 'pages', argv: ['pages'], cwd: '/work' }),
    ).rejects.toThrow('尚未收尾')
  })

  it('没有正在记录的命令时补字段什么也不做', async () => {
    const fixture = await createFixture()

    expect(() => {
      fixture.journal.note({ remoteExitCode: 1 })
    }).not.toThrow()
    await expect(readFile(fixture.commandsPath, 'utf8')).rejects.toThrow()
  })
})

describe('命令记录：凭据脱敏', () => {
  it('开关后的值换成占位符，其余参数原样保留', () => {
    // Act
    const redacted = redactArgv([
      'login',
      '--password',
      'hunter2',
      '--token=abc123',
      '--instance',
      'af9c-1',
    ])

    // Assert
    expect(redacted).toEqual([
      'login',
      '--password',
      REDACTED_VALUE,
      `--token=${REDACTED_VALUE}`,
      '--instance',
      'af9c-1',
    ])
  })
})
