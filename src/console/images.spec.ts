import { describe, expect, it } from 'vitest'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import { normalizePrivateImageStatus } from '../domain/image.js'
import { ConfigError, ImageNameExistsError, ImageNotFoundError } from '../errors.js'
import type { ConsoleChannel, ConsoleRuntimeContext, InstanceListPort, ListInstancesOptions } from './ports.js'
import {
  PRIVATE_IMAGE_PAGE_MARKER,
  SAVE_IMAGE_DIALOG_MARKER,
  createImageActions,
  parsePrivateImagePage,
  parseSaveImageDialog,
  privateImageRawRowToSnapshot,
} from './images.js'

function makeChannel(
  handler: (script: string) => unknown,
  calls: string[] = [],
): ConsoleChannel {
  return {
    goto: async (url) => {
      calls.push(`goto:${url}`)
    },
    currentUrl: async () => 'https://www.autodl.com/console/image',
    evaluate: async <Result>(script: string): Promise<Result> => {
      calls.push(
        script.includes(PRIVATE_IMAGE_PAGE_MARKER)
          ? 'eval:image-page'
          : script.includes(SAVE_IMAGE_DIALOG_MARKER)
            ? 'eval:save-dialog'
            : 'eval:other',
      )
      return handler(script) as Result
    },
    click: async (selector) => {
      calls.push(`click:${selector}`)
    },
    clickAndWaitForResponse: async () => false,
    countVisible: async () => 1,
    type: async (selector, text) => {
      calls.push(`type:${selector}:${text}`)
    },
    waitFor: async () => undefined,
    waitForGone: async () => undefined,
    screenshot: async () => undefined,
    close: async () => undefined,
  }
}

function fakeInstances(snapshot: ConsoleInstanceSnapshot | null): InstanceListPort {
  return {
    listInstances: async (_options?: ListInstancesOptions) => (snapshot === null ? [] : [snapshot]),
  }
}

function makeInstance(overrides: Partial<ConsoleInstanceSnapshot> = {}): ConsoleInstanceSnapshot {
  return {
    instanceId: 'inst-1',
    name: 'tts',
    status: 'stopped',
    statusRaw: '已关机',
    gpuSpec: 'vGPU-32GB',
    systemDiskUsed: '1%',
    dataDiskUsed: '2%',
    dataDiskCopyInProgress: false,
    health: '正常',
    billingMode: '按量计费',
    autoReleaseAt: null,
    balanceWarning: null,
    timedShutdownAt: null,
    sshCommand: null,
    noGpuMode: null,
    ...overrides,
  }
}

function context(
  channel: ConsoleChannel,
  instances: InstanceListPort,
  now = { value: 0 },
): ConsoleRuntimeContext {
  return {
    channel,
    instances,
    logDir: '/tmp/deploydeck-test',
    timeoutMs: 120_000,
    pollIntervalMs: 1_000,
    clock: {
      now: () => now.value,
      sleep: async (ms) => {
        now.value += ms
      },
    },
  }
}

const IMAGE_PAGE = {
  ready: true,
  rows: [
    {
      cellCount: 10,
      imageUuid: 'image-3d14da9835',
      name: 'tts-deps-3proj-20261218',
      sizeText: '19.37GB',
      statusText: '就绪',
      shareText: '私有镜像',
      sourceText: 'AutoDL',
      regionText: '西北B区',
      baseImageText: 'PyTorch 2.12.1 Python 3.12(ubuntu22.04) CUDA 13.0',
      createdAtText: '2026-12-18 05:46:33',
    },
  ],
  nextSelector: null,
}

describe('private image page parsing', () => {
  it('normalizes Chinese and English image statuses', () => {
    expect(normalizePrivateImageStatus('就绪', '')).toBe('finished')
    expect(normalizePrivateImageStatus('保存中', '')).toBe('saving')
    expect(normalizePrivateImageStatus('失败', '')).toBe('failed')
    expect(normalizePrivateImageStatus('未完成', '')).toBe('saving')
    expect(normalizePrivateImageStatus('完成失败', '')).toBe('failed')
  })

  it('parses the image page snapshot and converts a row', () => {
    const page = parsePrivateImagePage(IMAGE_PAGE)
    expect(page.ready).toBe(true)
    expect(page.rows).toHaveLength(1)
    const snapshot = privateImageRawRowToSnapshot(page.rows[0]!)
    expect(snapshot).toMatchObject({
      imageUuid: 'image-3d14da9835',
      name: 'tts-deps-3proj-20261218',
      status: 'finished',
      statusRaw: '就绪',
      createdAt: '2026-12-18T05:46:33.000+08:00',
      sourceDataCenters: ['westDC3'],
    })
    expect(snapshot.sizeBytes).toBe(Math.round(19.37 * 1024 ** 3))
  })

  it('rejects malformed rows instead of returning empty results', () => {
    expect(() => parsePrivateImagePage({ ...IMAGE_PAGE, rows: [{ ...IMAGE_PAGE.rows[0], cellCount: 3 }] })).toThrow(
      '预期 10 列',
    )
  })

  it('parses save image dialog state', () => {
    expect(parseSaveImageDialog({ present: false })).toMatchObject({ present: false })
    const dialog = parseSaveImageDialog({
      present: true,
      ambiguous: false,
      title: '保存镜像',
      inputValue: '',
      inputSelector: '[data-fake="input"]',
      confirmSelector: '[data-fake="confirm"]',
      errors: [],
    })
    expect(dialog).toMatchObject({ present: true, inputSelector: '[data-fake="input"]' })
    expect(() => parseSaveImageDialog({ present: true, ambiguous: 'no' })).toThrow()
  })
})

describe('createImageActions (pure web)', () => {
  it('lists private images from the console image page DOM', async () => {
    const calls: string[] = []
    const channel = makeChannel(() => IMAGE_PAGE, calls)
    const action = createImageActions(context(channel, fakeInstances(makeInstance())))
    const images = await action.listImages()
    expect(images).toHaveLength(1)
    expect(images[0]?.imageUuid).toBe('image-3d14da9835')
    expect(calls.some((call) => call.startsWith('goto:https://www.autodl.com/console/image?__deploydeck_refresh='))).toBe(
      true,
    )
    expect(calls).toContain('eval:image-page')
  })

  it('rejects duplicate image names before opening the save dialog', async () => {
    const channel = makeChannel(() => IMAGE_PAGE)
    const action = createImageActions(context(channel, fakeInstances(makeInstance())))
    await expect(
      action.saveImage({ instanceId: 'inst-1', imageName: 'tts-deps-3proj-20261218' }),
    ).rejects.toBeInstanceOf(ImageNameExistsError)
  })

  it('waitForImage reloads the image page on every poll and returns when finished', async () => {
    let pageReads = 0
    const urls: string[] = []
    const channel = makeChannel(() => {
      pageReads += 1
      const statusText = pageReads >= 3 ? '就绪' : '保存中'
      return {
        ...IMAGE_PAGE,
        rows: [{ ...IMAGE_PAGE.rows[0], statusText }],
      }
    })
    const originalGoto = channel.goto.bind(channel)
    channel.goto = async (url) => {
      urls.push(url)
      await originalGoto(url)
    }
    const action = createImageActions(context(channel, fakeInstances(makeInstance())))
    const result = await action.waitForImage('image-3d14da9835', { timeoutMs: 120_000 })
    expect(result.status).toBe('finished')
    expect(urls.length).toBeGreaterThanOrEqual(3)
    expect(new Set(urls).size).toBe(urls.length)
    expect(urls.every((url) => url.includes('__deploydeck_refresh='))).toBe(true)
  })

  it('validates names and missing UUIDs', async () => {
    const channel = makeChannel(() => ({ ready: true, rows: [], nextSelector: null }))
    const action = createImageActions(context(channel, fakeInstances(makeInstance())))
    await expect(action.saveImage({ instanceId: 'inst-1', imageName: '  ' })).rejects.toBeInstanceOf(ConfigError)
    await expect(action.saveImage({ instanceId: 'inst-1', imageName: 'x'.repeat(33) })).rejects.toBeInstanceOf(
      ConfigError,
    )
    await expect(action.getImage('image-missing')).rejects.toBeInstanceOf(ImageNotFoundError)
  })
})
