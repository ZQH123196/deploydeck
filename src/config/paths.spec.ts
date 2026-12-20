import { describe, expect, it } from 'vitest'
import { ConfigError } from '../errors.js'
import {
  DEFAULT_PTY_SERVICE_LIMITS,
  isE2eProcess,
  resolveBalanceWarnBelowYuan,
  resolveChromeExecutableOverride,
  resolveChromeProfileDir,
  resolveChromeProfileDirForChrome,
  probeWindowsProfileRoot,
  resolveCdpPort,
  resolveConfigDir,
  resolveConsoleInstanceListUrl,
  resolveConsoleTraceEnabled,
  resolveTraceDeployDir,
  resolveTraceStorageWarnBytes,
  resolvePtyServiceLimits,
  resolveServiceAllowedOrigins,
  resolveStateDir,
  resolveWslDistroName,
} from './paths.js'

/**
 * 配置读取唯一入口的判据。
 *
 * 这些函数是所有环境变量的唯一读取点：改默认值、加校验只改这里。
 */

describe('目录默认值', () => {
  it('配置目录默认 ~/.config/deploydeck，环境变量可覆盖', () => {
    expect(resolveConfigDir({})).toContain(joinTail('.config', 'deploydeck'))
    expect(resolveConfigDir({ DEPLOYDECK_CONFIG_DIR: '/custom/config' })).toBe('/custom/config')
  })

  it('状态目录默认 ~/.local/state/deploydeck，环境变量可覆盖', () => {
    expect(resolveStateDir({})).toContain(joinTail('.local', 'state', 'deploydeck'))
    expect(resolveStateDir({ DEPLOYDECK_STATE_DIR: '/custom/state' })).toBe('/custom/state')
  })
})

describe('专用 Chrome 的 user-data-dir', () => {
  it('默认落状态目录，不落配置目录', () => {
    // 判据：配置目录由人写、机器只读，而 Chrome 会往 user-data-dir 写登录态。
    const dir = resolveChromeProfileDir({
      DEPLOYDECK_CONFIG_DIR: '/custom/config',
      DEPLOYDECK_STATE_DIR: '/custom/state',
    })

    expect(dir).toBe('/custom/state/chrome-profile')
    expect(dir.startsWith('/custom/config')).toBe(false)
  })

  it('显式覆盖优先', () => {
    expect(
      resolveChromeProfileDir({
        DEPLOYDECK_STATE_DIR: '/custom/state',
        DEPLOYDECK_CHROME_PROFILE_DIR: '/custom/profile',
      }),
    ).toBe('/custom/profile')
  })
})

describe('专用 Chrome 环境变量', () => {
  it('可执行文件覆盖值来自配置入口，没配时为空串', () => {
    expect(resolveChromeExecutableOverride({})).toBe('')
    expect(
      resolveChromeExecutableOverride({ DEPLOYDECK_CHROME_EXECUTABLE: '/opt/chrome' }),
    ).toBe('/opt/chrome')
  })

  it('WSL 分发名来自配置入口，没配时为空串', () => {
    expect(resolveWslDistroName({})).toBe('')
    expect(resolveWslDistroName({ WSL_DISTRO_NAME: 'Ubuntu-24.04' })).toBe('Ubuntu-24.04')
  })
})

describe('控制台 trace 录制开关', () => {
  it('默认开启', () => {
    expect(resolveConsoleTraceEnabled({})).toBe(true)
    expect(resolveConsoleTraceEnabled({ DEPLOYDECK_TRACE: '' })).toBe(true)
  })

  it('只接受 1 或 0，非法值直接抛 ConfigError', () => {
    expect(resolveConsoleTraceEnabled({ DEPLOYDECK_TRACE: '1' })).toBe(true)
    expect(resolveConsoleTraceEnabled({ DEPLOYDECK_TRACE: '0' })).toBe(false)
    expect(() => resolveConsoleTraceEnabled({ DEPLOYDECK_TRACE: 'true' })).toThrow(ConfigError)
  })

  it('部署目录与 trace 告警阈值从配置读取，缺省保持兜底与 1 GiB', () => {
    expect(resolveTraceDeployDir({})).toBeUndefined()
    expect(resolveTraceDeployDir({ DEPLOYDECK_DEPLOY_DIR: '  ' })).toBeUndefined()
    expect(resolveTraceDeployDir({ DEPLOYDECK_DEPLOY_DIR: '/repo/docs/deploy/r01-x' })).toBe(
      '/repo/docs/deploy/r01-x',
    )
    expect(resolveTraceStorageWarnBytes({})).toBe(1024 * 1024 * 1024)
    expect(resolveTraceStorageWarnBytes({ DEPLOYDECK_TRACE_STORAGE_WARN_BYTES: '2048' })).toBe(
      2048,
    )
    expect(() =>
      resolveTraceStorageWarnBytes({ DEPLOYDECK_TRACE_STORAGE_WARN_BYTES: '0' }),
    ).toThrow(ConfigError)
    expect(() =>
      resolveTraceStorageWarnBytes({ DEPLOYDECK_TRACE_STORAGE_WARN_BYTES: '1.5' }),
    ).toThrow(ConfigError)
  })
})

describe('余额告警阈值', () => {
  it('没有配置时启动期报错，并说清要配哪个变量', () => {
    let caught: unknown
    try {
      resolveBalanceWarnBelowYuan({})
    } catch (error: unknown) {
      caught = error
    }
    expect(caught).toBeInstanceOf(ConfigError)
    if (!(caught instanceof ConfigError)) {
      throw new Error('期望抛出 ConfigError')
    }
    expect(caught.message).toContain('DEPLOYDECK_BALANCE_WARN_BELOW_YUAN')
    expect(caught.exitCode).toBe(2)
  })

  it('合法值原样返回，0 也合法（只在欠费时告警）', () => {
    expect(resolveBalanceWarnBelowYuan({ DEPLOYDECK_BALANCE_WARN_BELOW_YUAN: '20' })).toBe(20)
    expect(resolveBalanceWarnBelowYuan({ DEPLOYDECK_BALANCE_WARN_BELOW_YUAN: '0' })).toBe(0)
    expect(resolveBalanceWarnBelowYuan({ DEPLOYDECK_BALANCE_WARN_BELOW_YUAN: '1.5' })).toBe(1.5)
  })

  it.each([['-1'], ['abc'], ['NaN'], ['Infinity'], [' ']])(
    '非法值 %s 报 ConfigError，不猜默认值',
    (raw) => {
      expect(() => resolveBalanceWarnBelowYuan({ DEPLOYDECK_BALANCE_WARN_BELOW_YUAN: raw })).toThrow(
        ConfigError,
      )
    },
  )
})

describe('CDP 端口', () => {
  it('默认 9222，非法值报 ConfigError', () => {
    expect(resolveCdpPort({})).toBe(9222)
    expect(resolveCdpPort({ DEPLOYDECK_CDP_PORT: '9333' })).toBe(9333)
    expect(() => resolveCdpPort({ DEPLOYDECK_CDP_PORT: '0' })).toThrow(ConfigError)
    expect(() => resolveCdpPort({ DEPLOYDECK_CDP_PORT: 'abc' })).toThrow(ConfigError)
  })
})

/** 跨平台断言路径尾巴：只关心相对结构，不关心分隔符与主目录。 */
function joinTail(...segments: readonly string[]): string {
  return segments.join('/')
}

describe('传给 Chrome 的 profile 目录', () => {
  it('WSL 下落 Windows 本地磁盘，不落状态目录', () => {
    // 判据：Chrome 在 \\wsl.localhost 上无法给 LevelDB 加锁，登录态写不进磁盘。
    const dir = resolveChromeProfileDirForChrome(
      { DEPLOYDECK_STATE_DIR: '/home/me/.local/state/deploydeck' },
      'linux',
      'C:\\Users\\me\\AppData\\Local',
    )

    expect(dir).toBe('C:\\Users\\me\\AppData\\Local\\deploydeck\\chrome-profile')
  })

  it('非 WSL 平台落状态目录', () => {
    expect(
      resolveChromeProfileDirForChrome({ DEPLOYDECK_STATE_DIR: '/custom/state' }, 'darwin', 'C:\\x'),
    ).toBe('/custom/state/chrome-profile')
  })

  it('显式覆盖优先，原样使用', () => {
    expect(
      resolveChromeProfileDirForChrome(
        { DEPLOYDECK_CHROME_PROFILE_DIR: 'D:\\custom\\profile' },
        'linux',
        'C:\\Users\\me\\AppData\\Local',
      ),
    ).toBe('D:\\custom\\profile')
  })

  it('WSL 里读不到 Windows 目录时回退状态目录，不猜路径', () => {
    expect(resolveChromeProfileDirForChrome({ DEPLOYDECK_STATE_DIR: '/s' }, 'linux', undefined)).toBe(
      '/s/chrome-profile',
    )
  })

  it('进程环境里没有 LOCALAPPDATA 时，显式覆盖值优先于探测', async () => {
    // WSL 默认不注入 %LOCALAPPDATA%，探测会真的去问 cmd.exe；这里断言覆盖值先被采用。
    const root = await probeWindowsProfileRoot({ DEPLOYDECK_WINDOWS_PROFILE_ROOT: 'D:\\dd' })

    expect(root).toBe('D:\\dd')
  })
})

describe('真机测试进程判据', () => {
  it('只有 DEPLOYDECK_E2E=1 才算测试进程', () => {
    expect(isE2eProcess({ DEPLOYDECK_E2E: '1' })).toBe(true)
    expect(isE2eProcess({})).toBe(false)
    expect(isE2eProcess({ DEPLOYDECK_E2E: '0' })).toBe(false)
  })
})

describe('resolveConsoleInstanceListUrl：控制台列表页地址', () => {
  it('缺省指向容器实例列表页', () => {
    expect(resolveConsoleInstanceListUrl({})).toBe('https://www.autodl.com/console/instance/list')
  })

  it('覆盖值原样生效', () => {
    expect(
      resolveConsoleInstanceListUrl({
        DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL: 'https://www.autodl.com/console/instance/pro/list',
      }),
    ).toBe('https://www.autodl.com/console/instance/pro/list')
  })

  it('不是合法 URL 时抛 ConfigError，不静默回退到默认值', () => {
    expect(() =>
      resolveConsoleInstanceListUrl({ DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL: 'not-a-url' }),
    ).toThrow(ConfigError)
  })

  it('协议不是 http 或 https 时抛 ConfigError', () => {
    expect(() =>
      resolveConsoleInstanceListUrl({ DEPLOYDECK_CONSOLE_INSTANCE_LIST_URL: 'file:///tmp/x' }),
    ).toThrow(ConfigError)
  })
})

describe('Web PTY 限制与 Origin 白名单配置', () => {
  it('缺省给出一组保守限制', () => {
    expect(resolvePtyServiceLimits({})).toEqual(DEFAULT_PTY_SERVICE_LIMITS)
  })

  it('并发、空闲与最长会话限制可分别覆盖', () => {
    expect(
      resolvePtyServiceLimits({
        DEPLOYDECK_PTY_MAX_SESSIONS: '8',
        DEPLOYDECK_PTY_IDLE_TIMEOUT_MS: '30000',
        DEPLOYDECK_PTY_SESSION_TIMEOUT_MS: '600000',
      }),
    ).toEqual({ maxSessions: 8, idleTimeoutMs: 30000, sessionTimeoutMs: 600000 })
  })

  it('非法限制值启动失败，不静默回退', () => {
    expect(() => resolvePtyServiceLimits({ DEPLOYDECK_PTY_MAX_SESSIONS: '0' })).toThrow(ConfigError)
    expect(() => resolvePtyServiceLimits({ DEPLOYDECK_PTY_IDLE_TIMEOUT_MS: 'abc' })).toThrow(
      ConfigError,
    )
    expect(() => resolvePtyServiceLimits({ DEPLOYDECK_PTY_SESSION_TIMEOUT_MS: '-1' })).toThrow(
      ConfigError,
    )
  })

  it('Origin 白名单缺省不配置，由服务按监听地址生成', () => {
    expect(resolveServiceAllowedOrigins({})).toBeUndefined()
  })

  it('Origin 白名单接受逗号分隔的纯 Origin，拒绝带路径或非法项', () => {
    expect(
      resolveServiceAllowedOrigins({
        DEPLOYDECK_SERVICE_ALLOWED_ORIGINS: 'http://127.0.0.1:8788, https://web.example.com',
      }),
    ).toEqual(['http://127.0.0.1:8788', 'https://web.example.com'])

    expect(() =>
      resolveServiceAllowedOrigins({ DEPLOYDECK_SERVICE_ALLOWED_ORIGINS: 'http://x.test/path' }),
    ).toThrow(ConfigError)
    expect(() =>
      resolveServiceAllowedOrigins({ DEPLOYDECK_SERVICE_ALLOWED_ORIGINS: 'not-a-url' }),
    ).toThrow(ConfigError)
  })
})
