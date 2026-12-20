import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { BrowserContext } from 'playwright'
import type { Logger } from '../logging/logger.js'
import {
  CONSOLE_TRACE_DIRECTORY_NAME,
  CONSOLE_TRACE_INDEX_NAME,
  createConsoleTracer,
  resetConsoleTraceLocksForTest,
  type ConsoleTracer,
} from './trace.js'
import { createTracedConsoleChannel } from './traced-channel.js'
import type { ConsoleChannel } from './ports.js'

class FakeTracing {
  readonly calls: string[] = []
  readonly startOptions: unknown[] = []
  readonly groups: string[] = []
  stopPaths: Array<string | undefined> = []
  startError: Error | undefined
  stopError: Error | undefined
  groupError: Error | undefined
  groupEndError: Error | undefined
  stopWait: Promise<void> | undefined

  async start(options?: unknown): Promise<void> {
    this.calls.push('start')
    this.startOptions.push(options)
    if (this.startError !== undefined) {
      throw this.startError
    }
  }

  async stop(options?: { readonly path?: string }): Promise<void> {
    this.calls.push('stop')
    this.stopPaths.push(options?.path)
    if (this.stopWait !== undefined) {
      await this.stopWait
    }
    if (this.stopError !== undefined) {
      throw this.stopError
    }
    if (options?.path !== undefined) {
      const { writeFile } = await import('node:fs/promises')
      await writeFile(options.path, 'fake-trace-zip', 'utf8')
    }
  }

  async group(name: string): Promise<unknown> {
    this.calls.push(`group:${name}`)
    if (this.groupError !== undefined) {
      throw this.groupError
    }
    this.groups.push(name)
    return {}
  }

  async groupEnd(): Promise<void> {
    this.calls.push('groupEnd')
    if (this.groupEndError !== undefined) {
      throw this.groupEndError
    }
  }
}

interface FakeContext {
  readonly tracing: FakeTracing
}

function fakeContext(tracing: FakeTracing = new FakeTracing()): BrowserContext {
  return { tracing } as unknown as BrowserContext
}

function createFakeLogger(): {
  readonly logger: Logger
  readonly events: Array<{ readonly level: string; readonly event: string; readonly fields?: Record<string, unknown> }>
} {
  const events: Array<{
    readonly level: string
    readonly event: string
    readonly fields?: Record<string, unknown>
  }> = []
  const logger: Logger = {
    info: (event, fields) => {
      events.push({ level: 'info', event, ...(fields === undefined ? {} : { fields }) })
    },
    warn: (event, fields) => {
      events.push({ level: 'warn', event, ...(fields === undefined ? {} : { fields }) })
    },
    error: (event, fields) => {
      events.push({ level: 'error', event, ...(fields === undefined ? {} : { fields }) })
    },
  }
  return { logger, events }
}

const temporaryDirs: string[] = []

afterEach(async () => {
  resetConsoleTraceLocksForTest()
  await Promise.all(
    temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })),
  )
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'deploydeck-trace-'))
  temporaryDirs.push(dir)
  return dir
}

async function readIndex(logDir: string): Promise<readonly Record<string, unknown>[]> {
  const text = await readFile(
    join(logDir, CONSOLE_TRACE_DIRECTORY_NAME, CONSOLE_TRACE_INDEX_NAME),
    'utf8',
  )
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>)
}

function makeTracer(
  logDir: string,
  context: BrowserContext,
  options: {
    readonly lockKey?: string
    readonly logger?: Logger
    readonly randomSuffix?: () => string
    readonly stopTimeoutMs?: number
    readonly startTimeoutMs?: number
    readonly rawSubdirectory?: string
    readonly storageCheck?:
      | { readonly deployDir?: string; readonly stateDir?: string; readonly thresholdBytes?: number }
      | undefined
  } = {},
): ConsoleTracer {
  return createConsoleTracer({
    enabled: true,
    logDir,
    contextProvider: async () => context,
    randomSuffix: options.randomSuffix ?? (() => 'abcd'),
    ...(options.lockKey === undefined ? {} : { lockKey: options.lockKey }),
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: options.stopTimeoutMs }),
    ...(options.startTimeoutMs === undefined ? {} : { startTimeoutMs: options.startTimeoutMs }),
    ...(options.rawSubdirectory === undefined
      ? {}
      : { rawSubdirectory: options.rawSubdirectory }),
    ...(options.storageCheck === undefined ? {} : { storageCheck: options.storageCheck }),
  })
}

describe('ConsoleTracer：录制成功与落盘', () => {
  it('关闭时不连浏览器、不写目录，动作结果原样返回', async () => {
    const logDir = await tempDir()
    let connected = 0
    const tracer = createConsoleTracer({
      enabled: false,
      logDir,
      contextProvider: async () => {
        connected += 1
        return fakeContext()
      },
    })

    const result = await tracer.run('disabled', async () => 'ok')

    expect(result).toBe('ok')
    expect(connected).toBe(0)
    expect(await readdir(logDir)).toEqual([])
    expect(tracer.enabled).toBe(false)
    expect(tracer.active).toBe(false)
  })

  it('录制成功写出 trace.zip，清单记成功，Playwright 选项含截图/快照/源码', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    const { logger, events } = createFakeLogger()
    const tracer = makeTracer(logDir, fakeContext(tracing), { logger })
    const order: string[] = []

    const result = await tracer.run('provider.clone', async () => {
      order.push('work')
      return 42
    })

    expect(result).toBe(42)
    expect(order).toEqual(['work'])
    expect(tracing.startOptions).toEqual([
      {
        screenshots: true,
        snapshots: true,
        sources: true,
        title: 'deploydeck provider.clone',
      },
    ])
    const entries = await readIndex(logDir)
    expect(entries).toHaveLength(1)
    const entry = entries[0]
    expect(entry?.['label']).toBe('provider.clone')
    expect(entry?.['traceStatus']).toBe('ok')
    expect(entry?.['actionStatus']).toBe('succeeded')
    expect(entry?.['traceFile']).toMatch(
      /^traces\/trace-\d{14}-[0-9a-f]{4}-provider-clone\.zip$/,
    )
    expect(entry?.['traceError']).toBeNull()
    expect(entry?.['sizeBytes']).toBe('fake-trace-zip'.length)
    const file = String(entry?.['traceFile'])
    expect(await readFile(join(logDir, file), 'utf8')).toBe('fake-trace-zip')
    expect(events.some((event) => event.event === 'console.trace.saved')).toBe(true)
    expect(events.some((event) => event.level === 'error')).toBe(false)
  })

  it('部署目录布局：zip 落 traces/raw/，index.jsonl 在 traces/ 下，清单记相对路径与大小', async () => {
    const deployDir = await tempDir()
    const tracing = new FakeTracing()
    const tracer = makeTracer(deployDir, fakeContext(tracing), { rawSubdirectory: 'raw' })

    await expect(tracer.run('provider.listInstances', async () => 'ok')).resolves.toBe('ok')

    const entries = await readIndex(deployDir)
    expect(entries).toHaveLength(1)
    const entry = entries[0]
    expect(entry?.['traceFile']).toMatch(
      /^traces\/raw\/trace-\d{14}-[0-9a-f]{4}-provider-listinstances\.zip$/,
    )
    expect(entry?.['sizeBytes']).toBe('fake-trace-zip'.length)
    const file = String(entry?.['traceFile'])
    expect(await readFile(join(deployDir, file), 'utf8')).toBe('fake-trace-zip')
    const rawFiles = await readdir(join(deployDir, 'traces', 'raw'))
    expect(rawFiles).toHaveLength(1)
    expect(rawFiles[0]?.endsWith('.zip')).toBe(true)
  })

  it('落盘后检查 trace 占用：超阈值打 console.trace.storage_warning 且只提示不删除 zip', async () => {
    const deployDir = await tempDir()
    const tracing = new FakeTracing()
    const { logger, events } = createFakeLogger()
    const tracer = makeTracer(deployDir, fakeContext(tracing), {
      logger,
      rawSubdirectory: 'raw',
      storageCheck: { deployDir, thresholdBytes: 4 },
    })

    await expect(tracer.run('provider.powerOn', async () => 'done')).resolves.toBe('done')

    const warning = events.find((event) => event.event === 'console.trace.storage_warning')
    expect(warning?.level).toBe('warn')
    expect(warning?.fields?.['thresholdBytes']).toBe(4)
    expect(Number(warning?.fields?.['currentBytes'])).toBeGreaterThan(4)
    expect(String(warning?.fields?.['cleanupHint'])).toContain('traces/raw/*.zip')
    const entries = await readIndex(deployDir)
    const file = join(deployDir, String(entries[0]?.['traceFile']))
    expect(await readFile(file, 'utf8')).toBe('fake-trace-zip')
  })

  it('嵌套 run 并入当前 trace 的分组，不重复启停', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    const tracer = makeTracer(logDir, fakeContext(tracing))

    const result = await tracer.run('action', async () => {
      return await tracer.run('provider.powerOn', async () => {
        await tracer.group('deploydeck click #start', async () => 'clicked')
        return 'powered'
      })
    })

    expect(result).toBe('powered')
    expect(tracing.calls.filter((call) => call === 'start')).toHaveLength(1)
    expect(tracing.calls.filter((call) => call === 'stop')).toHaveLength(1)
    expect(tracing.groups).toEqual(['provider.powerOn', 'deploydeck click #start'])
    expect(await readIndex(logDir)).toHaveLength(1)
  })
})

describe('ConsoleTracer：失败语义', () => {
  it('原动作抛错时 trace 照常落盘，原错误原样抛出（不吞、不替换）', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    const tracer = makeTracer(logDir, fakeContext(tracing))
    const original = new Error('点击失败：页面结构不符')

    await expect(
      tracer.run('provider.powerOn', async () => {
        throw original
      }),
    ).rejects.toBe(original)

    const entries = await readIndex(logDir)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.['actionStatus']).toBe('failed')
    expect(entries[0]?.['traceStatus']).toBe('ok')
    expect(entries[0]?.['traceFile']).not.toBeNull()
  })

  it('录制启动失败：动作照常执行并返回，清单记失败且打 error 日志', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    tracing.startError = new Error('tracing unavailable')
    const { logger, events } = createFakeLogger()
    const tracer = makeTracer(logDir, fakeContext(tracing), { logger, lockKey: 'browser-a' })

    const result = await tracer.run('provider.listInstances', async () => 'listed')

    expect(result).toBe('listed')
    const entries = await readIndex(logDir)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(entries[0]?.['traceFile']).toBeNull()
    expect(String(entries[0]?.['traceError'])).toContain('tracing unavailable')
    expect(entries[0]?.['actionStatus']).toBe('succeeded')
    expect(events.some((event) => event.level === 'error' && event.event === 'console.trace.failed')).toBe(true)

    // 锁已释放：下一次录制可以正常开始。
    tracing.startError = undefined
    await expect(tracer.run('provider.powerOff', async () => 'off')).resolves.toBe('off')
    expect((await readIndex(logDir))[1]?.['traceStatus']).toBe('ok')
  })

  it('原动作失败且录制落盘也失败：原动作错误仍原样抛出，失败写入清单与日志', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    tracing.stopError = new Error('停止录制失败')
    const { logger, events } = createFakeLogger()
    const tracer = makeTracer(logDir, fakeContext(tracing), { logger })
    const original = new Error('原动作失败')

    await expect(
      tracer.run('provider.destroy', async () => {
        throw original
      }),
    ).rejects.toBe(original)

    const entries = await readIndex(logDir)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.['actionStatus']).toBe('failed')
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(entries[0]?.['traceFile']).toBeNull()
    expect(String(entries[0]?.['traceError'])).toContain('停止录制失败')
    expect(events.some((event) => event.level === 'error' && event.event === 'console.trace.failed')).toBe(true)
  })

  it('录制落盘失败不改变原动作的成功结果，但不静默（清单失败 + error 日志）', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    tracing.stopError = new Error('磁盘写入失败')
    const { logger, events } = createFakeLogger()
    const tracer = makeTracer(logDir, fakeContext(tracing), { logger })

    await expect(tracer.run('provider.clone', async () => 'created')).resolves.toBe('created')

    const entries = await readIndex(logDir)
    expect(entries[0]?.['actionStatus']).toBe('succeeded')
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(String(entries[0]?.['traceError'])).toContain('磁盘写入失败')
    expect(events.filter((event) => event.level === 'error')).toHaveLength(1)
  })

  it('分组失败记入清单，原动作照常返回且原动作错误不被覆盖', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    tracing.groupError = new Error('group 失败')
    const tracer = makeTracer(logDir, fakeContext(tracing))

    const result = await tracer.run('action', async () =>
      await tracer.group('deploydeck click #b', async () => 'done'),
    )

    expect(result).toBe('done')
    const entries = await readIndex(logDir)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(String(entries[0]?.['traceError'])).toContain('group 失败')

    tracing.groupError = undefined
    tracing.groupEndError = new Error('groupEnd 失败')
    const original = new Error('点击失败')
    await expect(
      tracer.run('action2', async () =>
        await tracer.group('deploydeck click #c', async () => {
          throw original
        }),
      ),
    ).rejects.toBe(original)
    const entries2 = await readIndex(logDir)
    expect(entries2[1]?.['actionStatus']).toBe('failed')
    expect(entries2[1]?.['traceStatus']).toBe('failed')
    expect(String(entries2[1]?.['traceError'])).toContain('groupEnd 失败')
  })

  it('同一浏览器并发录制互斥：后到者记失败但不阻塞动作', async () => {
    const dirA = await tempDir()
    const dirB = await tempDir()
    const tracerA = makeTracer(dirA, fakeContext(new FakeTracing()), { lockKey: 'browser-1' })
    const tracerB = makeTracer(dirB, fakeContext(new FakeTracing()), { lockKey: 'browser-1' })
    let tracerBResult: string | undefined

    const resultA = await tracerA.run('action-a', async () => {
      tracerBResult = await tracerB.run('action-b', async () => 'b-ok')
      return 'a-ok'
    })

    expect(resultA).toBe('a-ok')
    expect(tracerBResult).toBe('b-ok')
    expect((await readIndex(dirA))[0]?.['traceStatus']).toBe('ok')
    const entriesB = await readIndex(dirB)
    expect(entriesB[0]?.['traceStatus']).toBe('failed')
    expect(String(entriesB[0]?.['traceError'])).toContain('已有录制在进行中')
  })

  it('生成录制 id 失败不抛给动作，清单记启动失败且不占锁', async () => {
    const logDir = await tempDir()
    const tracer = makeTracer(logDir, fakeContext(), {
      randomSuffix: () => {
        throw new Error('random failed')
      },
    })

    await expect(tracer.run('provider.clone', async () => 'done')).resolves.toBe('done')

    const entries = await readIndex(logDir)
    expect(entries).toHaveLength(1)
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(String(entries[0]?.['traceError'])).toContain('random failed')
  })

  it('启动录制超时：动作照常返回，清单记失败且打 error 日志', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    const tracer = createConsoleTracer({
      enabled: true,
      logDir,
      contextProvider: async () => fakeContext(tracing),
      lockKey: 'browser-start-timeout',
      startTimeoutMs: 20,
      stopTimeoutMs: 20,
    })
    const originalStart = tracing.start.bind(tracing)
    let releaseStart: (() => void) | undefined
    tracing.start = async (options?: unknown): Promise<void> => {
      await new Promise<void>((resolve) => {
        releaseStart = resolve
      })
      await originalStart(options)
    }

    await expect(tracer.run('action', async () => 'done')).resolves.toBe('done')
    const entries = await readIndex(logDir)
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(String(entries[0]?.['traceError'])).toContain('启动录制超时')
    releaseStart?.()
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
  })

  it('结束录制超时：写失败清单，锁延后到底层 stop 真正结束后释放', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    let releaseStop: (() => void) | undefined
    tracing.stopWait = new Promise<void>((resolve) => {
      releaseStop = resolve
    })
    const tracer = makeTracer(logDir, fakeContext(tracing), {
      lockKey: 'browser-timeout',
      stopTimeoutMs: 25,
    })

    await expect(tracer.run('action', async () => 'done')).resolves.toBe('done')
    const entries = await readIndex(logDir)
    expect(entries[0]?.['traceStatus']).toBe('failed')
    expect(String(entries[0]?.['traceError'])).toContain('结束录制超时')

    const whileHeldDir = await tempDir()
    const whileHeld = makeTracer(whileHeldDir, fakeContext(new FakeTracing()), {
      lockKey: 'browser-timeout',
    })
    await expect(whileHeld.run('other', async () => 'other-ok')).resolves.toBe('other-ok')
    expect((await readIndex(whileHeldDir))[0]?.['traceStatus']).toBe('failed')

    releaseStop?.()
    await new Promise((resolve) => {
      setTimeout(resolve, 20)
    })
    const afterDir = await tempDir()
    const after = makeTracer(afterDir, fakeContext(new FakeTracing()), {
      lockKey: 'browser-timeout',
    })
    await expect(after.run('after', async () => 'after-ok')).resolves.toBe('after-ok')
    expect((await readIndex(afterDir))[0]?.['traceStatus']).toBe('ok')
  })
})

describe('traced channel：原始 CDP 动作在 trace 里有可读分组名', () => {
  function fakeChannel(): { channel: ConsoleChannel; calls: string[] } {
    const calls: string[] = []
    const channel: ConsoleChannel = {
      goto: async (url) => {
        calls.push(`goto:${url}`)
      },
      currentUrl: async () => 'https://www.autodl.com/console/instance/list',
      evaluate: async <Result>() => {
        calls.push('evaluate')
        return true as Result
      },
      click: async (selector) => {
        calls.push(`click:${selector}`)
      },
      type: async (selector, text) => {
        calls.push(`type:${selector}:${text}`)
      },
      clickAndWaitForResponse: async (selector, urlIncludes) => {
        calls.push(`clickAndWait:${selector}:${urlIncludes}`)
        return true
      },
      countVisible: async () => 1,
      waitFor: async (selector) => {
        calls.push(`waitFor:${selector}`)
      },
      waitForGone: async (selector) => {
        calls.push(`waitForGone:${selector}`)
      },
      screenshot: async (filePath) => {
        calls.push(`screenshot:${filePath}`)
      },
      close: async () => {
        calls.push('close')
      },
    }
    return { channel, calls }
  }

  it('关闭录制时返回原通道，不额外包分组', () => {
    const { channel } = fakeChannel()
    const tracer = createConsoleTracer({
      enabled: false,
      logDir: '',
      contextProvider: async () => fakeContext(),
    })
    expect(createTracedConsoleChannel(channel, tracer)).toBe(channel)
  })

  it('录制中点击/输入/等待/截图带 deploydeck 前缀分组，evaluate 不重复套层', async () => {
    const logDir = await tempDir()
    const tracing = new FakeTracing()
    const tracer = makeTracer(logDir, fakeContext(tracing))
    const { channel, calls } = fakeChannel()
    const traced = createTracedConsoleChannel(channel, tracer)

    await tracer.run('action', async () => {
      await traced.goto('https://www.autodl.com/console/instance/list')
      await traced.evaluate('1')
      await traced.click('#start')
      await traced.type('#name', 'demo')
      await traced.clickAndWaitForResponse('.refresh-btn', '/api/v1/instance', 1000)
      await traced.waitFor('#row', 100)
      await traced.waitForGone('#dialog', 100)
      await traced.screenshot('/tmp/foo/bar.png')
    })

    expect(calls).toEqual([
      'goto:https://www.autodl.com/console/instance/list',
      'evaluate',
      'click:#start',
      'type:#name:demo',
      'clickAndWait:.refresh-btn:/api/v1/instance',
      'waitFor:#row',
      'waitForGone:#dialog',
      'screenshot:/tmp/foo/bar.png',
    ])
    expect(tracing.groups).toEqual([
      'deploydeck goto https://www.autodl.com/console/instance/list',
      'deploydeck click #start',
      'deploydeck type #name',
      'deploydeck clickAndWaitForResponse .refresh-btn',
      'deploydeck waitFor #row',
      'deploydeck waitForGone #dialog',
      'deploydeck screenshot bar.png',
    ])
  })
})
