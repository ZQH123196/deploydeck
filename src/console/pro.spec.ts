import { describe, expect, it } from 'vitest'
import type { ConsoleInstanceSnapshot } from '../domain/instance.js'
import {
  ConfigError,
  ProCapacityUnavailableError,
} from '../errors.js'
import {
  PRO_CREATE_NOTICES_MARKER,
  PRO_CREATE_STATE_MARKER,
  PRO_DROPDOWN_OPTIONS_MARKER,
  PRO_REGION_READ_MARKER,
  PRO_RENT_BUTTON_MARKER,
  buildReadProCreateStateScript,
  buildReadProDropdownOptionsScript,
  PRO_SYSTEM_DISK_BASE_GB,
  PRO_SYSTEM_DISK_MAX_SIZE_GB,
  chooseCheapestProCandidate,
  createProActions,
  formatProCudaVersion,
  normalizeProRegion,
  normalizeProSystemDiskSize,
  parseProCreateState,
  parseProDropdownOptions,
} from './pro.js'
import type { ConsoleChannel, ConsoleActionContext, ProGpuCandidate } from './ports.js'

const PRO_LIST_URL = 'https://www.autodl.com/console/instance/pro/list'
const PRO_CREATE_URL = 'https://www.autodl.com/create/pro'

function makeContext(
  channel: ConsoleChannel,
  now = { value: 0 },
): ConsoleActionContext {
  return {
    channel,
    consoleUrl: 'https://www.autodl.com/console/instance/list',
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

function candidate(overrides: Partial<ProGpuCandidate> = {}): ProGpuCandidate {
  return {
    gpuType: 'vGPU-32GB',
    gpuModelLabel: '4080(S)-32G',
    specName: '通用型',
    vcpuRange: '12~18',
    memoryRange: '60~90',
    idle: 80,
    total: 364,
    priceYuanPerHour: 1.68,
    normalPriceYuanPerHour: 1.77,
    ...overrides,
  }
}

function radio(text: string, value: string, checked: boolean) {
  return { text, value, checked, selector: `sel:radio:${value}` }
}

function model(name: string, value: string, idle: number, total: number, checked: boolean) {
  return { name, value, idle, total, checked, selector: `sel:model:${name}` }
}

function spec(
  name: string,
  price: number,
  origin: number,
  specId: string,
  checked = true,
) {
  return {
    specName: name,
    vcpuRange: '12~18',
    memoryRange: '60~90',
    priceYuan: price,
    originPriceYuan: origin,
    specId,
    checked,
    selector: `sel:spec:${name}`,
  }
}

function createState(overrides: Record<string, unknown> = {}) {
  return {
    url: PRO_CREATE_URL,
    billing: [radio('按量计费', 'payg', true), radio('包日', 'daily', false)],
    region: [radio('北京B区', 'beijingDC2', false), radio('西北B区', 'westDC3', true)],
    gpuModels: [
      model('5090-32G', 'RTX 5090', 50, 1064, false),
      model('4080(S)-32G', 'vGPU-32GB', 81, 364, false),
      model('3090-48G', 'vGPU-48GB-350W', 5, 128, false),
      model('4090D-24G', 'RTX 4090D', 0, 184, false),
    ],
    specs: [spec('性能型', 3.08, 3.24, '1', false)],
    cudaValue: '12.0',
    cudaSelector: 'sel:cuda',
    gpuCount: [
      radio('1', '1', true),
      radio('2', '2', false),
    ],
    imageTabs: [
      radio('基础镜像', 'basicImage', true),
      radio('社区镜像', 'CodeWithGPU', false),
      radio('我的镜像', 'customImage', false),
    ],
    imageName: '',
    imageSelectSelector: null as string | null,
    configFeeYuan: 3.08,
    dailyFeeYuan: 0.1,
    balanceYuan: 15.58,
    hasBaseDisk30Gb: true,
    diskExpandChecked: false,
    diskExpandAmountGb: null as number | null,
    diskExpandCheckboxSelector: 'sel:disk-expand' as string | null,
    diskExpandInputSelector: null as string | null,
    systemDiskSizeGb: 30,
    createButton: { text: '创建并开机', disabled: false, selector: 'sel:create' },
    notices: [],
    ...overrides,
  }
}

function rawInstanceRow(instanceId: string, name = '') {
  return {
    rowIndex: 0,
    cellTexts: [
      `西北B区 ${instanceId}`,
      '运行中',
      'vGPU-32GB * 1卡',
      '系统盘 65.08%',
      '正常',
      '按量计费',
      '1月29天23小时后释放',
      '',
      '',
      '关机更多',
    ],
    instanceId,
    instanceName: name,
    statusText: '运行中',
    statusProgressText: null,
    gpuSpecText: 'vGPU-32GB * 1卡',
    gpuTipsText: '',
    modeMarkText: '',
    diskLines: ['系统盘 65.08%'],
    billingText: '按量计费',
    billingWarning: '',
    releaseText: '1月29天23小时后释放',
    timedShutdownText: '',
  }
}

describe('pure Pro web helpers', () => {
  it('forces 西北B区/westDC3', () => {
    expect(normalizeProRegion(undefined)).toBe('westDC3')
    expect(normalizeProRegion('西北B区')).toBe('westDC3')
    expect(() => normalizeProRegion('beijingDC2')).toThrow(ConfigError)
  })

  it('formats CUDA version options', () => {
    expect(formatProCudaVersion(120)).toBe('12.0')
    expect(formatProCudaVersion(130)).toBe('13.0')
    expect(formatProCudaVersion(undefined)).toBeUndefined()
    expect(() => formatProCudaVersion(99)).toThrow(ConfigError)
  })

  it('normalizes Pro system disk total size (30-530GB)', () => {
    expect(normalizeProSystemDiskSize(undefined)).toBe(PRO_SYSTEM_DISK_BASE_GB)
    expect(normalizeProSystemDiskSize(30)).toBe(30)
    expect(normalizeProSystemDiskSize(50)).toBe(50)
    expect(normalizeProSystemDiskSize(100)).toBe(100)
    expect(normalizeProSystemDiskSize(PRO_SYSTEM_DISK_MAX_SIZE_GB)).toBe(
      PRO_SYSTEM_DISK_MAX_SIZE_GB,
    )
    expect(() => normalizeProSystemDiskSize(29)).toThrow(ConfigError)
    expect(() => normalizeProSystemDiskSize(531)).toThrow(ConfigError)
    expect(() => normalizeProSystemDiskSize(50.5)).toThrow(ConfigError)
  })

  it('chooses the cheapest available candidate and rejects empty capacity', () => {
    const selection = chooseCheapestProCandidate([
      candidate({ gpuModelLabel: '5090-32G', priceYuanPerHour: 3.08 }),
      candidate({ gpuModelLabel: '4080(S)-32G', priceYuanPerHour: 1.68 }),
      candidate({ gpuModelLabel: '3090-48G', priceYuanPerHour: 1.78 }),
    ])
    expect(selection.chosen.gpuModelLabel).toBe('4080(S)-32G')
    expect(selection.considered.map((item) => item.priceYuanPerHour)).toEqual([1.68, 1.78, 3.08])
    expect(() => chooseCheapestProCandidate([])).toThrow(ProCapacityUnavailableError)
  })

  it('parses create page state and dropdown options', () => {
    const state = parseProCreateState(createState())
    expect(state.gpuModels).toHaveLength(4)
    expect(state.region.find((item) => item.value === 'westDC3')?.checked).toBe(true)
    expect(
      parseProDropdownOptions([
        { text: 'tts-deps-3proj-20261218 西北B区使用该镜像创建实例更快', name: 'tts-deps-3proj-20261218', hint: '西北B区使用该镜像创建实例更快', selector: 'sel:img' },
      ]),
    ).toHaveLength(1)
  })

  it('all page scripts are DOM-only: no AutoDL API/fetch/localStorage', () => {
    const scripts = [
      buildReadProCreateStateScript(),
      buildReadProDropdownOptionsScript('cuda'),
      buildReadProDropdownOptionsScript('image'),
    ]
    for (const script of scripts) {
      expect(script).not.toContain('fetch(')
      expect(script).not.toContain('XMLHttpRequest')
      expect(script).not.toContain('localStorage')
      expect(script).not.toContain('/api/')
    }
  })
})

describe('createProActions via web clicks only', () => {
  it('selects 西北B区, cheapest model, CUDA 13.0, private image and clicks 创建并开机', async () => {
    let url = 'https://www.autodl.com/console/instance/list'
    let created = false
    let state = createState({
      region: [radio('北京B区', 'beijingDC2', true), radio('西北B区', 'westDC3', false)],
      gpuModels: [
        model('5090-32G', 'RTX 5090', 50, 1064, true),
        model('4080(S)-32G', 'vGPU-32GB', 20, 320, false),
        model('4090D-24G', 'RTX 4090D', 0, 184, false),
      ],
      imageTabs: [
        radio('基础镜像', 'basicImage', true),
        radio('我的镜像', 'customImage', false),
      ],
    })
    const westModels = [
      model('5090-32G', 'RTX 5090', 50, 1064, true),
      model('4080(S)-32G', 'vGPU-32GB', 81, 364, false),
      model('3090-48G', 'vGPU-48GB-350W', 5, 128, false),
      model('4090D-24G', 'RTX 4090D', 0, 184, false),
    ]
    const modelPrice: Record<string, { price: number; origin: number; spec: string; id: string }> = {
      '5090-32G': { price: 3.08, origin: 3.24, spec: '性能型', id: '1' },
      '4080(S)-32G': { price: 1.68, origin: 1.77, spec: '通用型', id: '3' },
      '3090-48G': { price: 1.78, origin: 1.87, spec: '通用型', id: '2' },
    }
    const selectModel = (name: string) => {
      const price = modelPrice[name]
      if (price === undefined) return
      state = {
        ...state,
        gpuModels: state.gpuModels.map((item) => ({ ...item, checked: item.name === name })),
        specs: [spec(price.spec, price.price, price.origin, price.id, true)],
        configFeeYuan: price.price,
      }
    }
    const channel: ConsoleChannel = {
      goto: async (next) => {
        url = next
      },
      currentUrl: async () => url,
      evaluate: async <Result>(script: string): Promise<Result> => {
        if (script.includes(PRO_RENT_BUTTON_MARKER)) return 'sel:rent' as Result
        if (script.includes(PRO_CREATE_STATE_MARKER)) return state as Result
        if (script.includes(PRO_DROPDOWN_OPTIONS_MARKER) && script.includes('// kind: cuda')) {
          return [
            { text: '13.0', name: '13.0', hint: '', selector: 'sel:cuda-opt:13.0' },
            { text: '12.0', name: '12.0', hint: '', selector: 'sel:cuda-opt:12.0' },
          ] as Result
        }
        if (script.includes(PRO_DROPDOWN_OPTIONS_MARKER) && script.includes('// kind: image')) {
          return [
            {
              text: 'tts-deps-3proj-20261218 西北B区使用该镜像创建实例更快',
              name: 'tts-deps-3proj-20261218',
              hint: '西北B区使用该镜像创建实例更快',
              selector: 'sel:image-opt',
            },
          ] as Result
        }
        if (script.includes('document.activeElement') && script.includes('blur')) return true as Result
        if (script.includes(PRO_REGION_READ_MARKER)) return '西北B区' as Result
        if (script.includes(PRO_CREATE_NOTICES_MARKER)) return [] as Result
        if (script.includes('identityTextsOf') && script.includes('statusProgressText')) {
          return (created
            ? [rawInstanceRow('pro-797500000001')]
            : []) as Result
        }
        if (script.includes("reason: 'no-table'")) {
          return { ready: true, reason: created ? 'rows' : 'empty', rowCount: created ? 1 : 0 } as Result
        }
        throw new Error(`unexpected script: ${script.slice(0, 120)}`)
      },
      click: async (selector) => {
        if (selector === '.refresh-btn') return
        if (selector === 'sel:rent') {
          url = PRO_CREATE_URL
          return
        }
        if (selector === 'sel:radio:westDC3') {
          state = {
            ...state,
            region: [radio('北京B区', 'beijingDC2', false), radio('西北B区', 'westDC3', true)],
            gpuModels: westModels,
          }
          return
        }
        if (selector.startsWith('sel:model:')) {
          selectModel(selector.slice('sel:model:'.length))
          return
        }
        if (selector === 'sel:cuda') return
        if (selector === 'sel:cuda-opt:13.0') {
          state = { ...state, cudaValue: '13.0' }
          return
        }
        if (selector === 'sel:radio:customImage') {
          state = {
            ...state,
            imageTabs: [
              radio('基础镜像', 'basicImage', false),
              radio('我的镜像', 'customImage', true),
            ],
            imageSelectSelector: 'sel:image-select',
          }
          return
        }
        if (selector === 'sel:image-select') return
        if (selector === 'sel:disk-expand') {
          state = { ...state, diskExpandChecked: true, diskExpandInputSelector: 'sel:disk-input' }
          return
        }
        if (selector === 'sel:image-opt') {
          state = { ...state, imageName: 'tts-deps-3proj-20261218' }
          return
        }
        if (selector === 'sel:create') {
          created = true
          url = PRO_LIST_URL
          return
        }
        if (selector.startsWith('sel:spec:')) return
        throw new Error(`unexpected click: ${selector}`)
      },
      clickAndWaitForResponse: async () => false,
      countVisible: async () => 1,
      type: async (selector, text) => {
        if (selector === 'sel:disk-input') {
          const amount = Number(text)
          state = {
            ...state,
            diskExpandAmountGb: amount,
            systemDiskSizeGb: 30 + amount,
            dailyFeeYuan: 0.89,
          }
          return
        }
        throw new Error(`unexpected type: ${selector}`)
      },
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => undefined,
    }
    const pro = createProActions(makeContext(channel))
    const result = await pro.port.createProInstance({
      imageName: 'tts-deps-3proj-20261218',
      region: 'westDC3',
      systemDiskSizeGb: 100,
      machineCudaV: 130,
    })
    expect(result).toMatchObject({
      instanceId: 'pro-797500000001',
      regionSign: 'westDC3',
      regionName: '西北B区',
      gpuModelLabel: '4080(S)-32G',
      priceYuanPerHour: 1.68,
      systemDiskSizeGb: 100,
      dailyFeeYuan: 0.89,
      imageName: 'tts-deps-3proj-20261218',
      imageUuid: null,
      cudaVersion: '13.0',
      status: 'running',
    })
    expect(result.consideredCandidates.map((item) => item.gpuModelLabel)).toEqual([
      '4080(S)-32G',
      '3090-48G',
      '5090-32G',
    ])
  })

  it('rejects empty image identifiers before touching the page', async () => {
    const channel: ConsoleChannel = {
      goto: async () => undefined,
      currentUrl: async () => PRO_LIST_URL,
      evaluate: async () => {
        throw new Error('should not evaluate')
      },
      click: async () => undefined,
      clickAndWaitForResponse: async () => false,
      countVisible: async () => 0,
      type: async () => undefined,
      waitFor: async () => undefined,
      waitForGone: async () => undefined,
      screenshot: async () => undefined,
      close: async () => undefined,
    }
    const pro = createProActions(makeContext(channel))
    await expect(pro.port.createProInstance({})).rejects.toBeInstanceOf(ConfigError)
  })
})
