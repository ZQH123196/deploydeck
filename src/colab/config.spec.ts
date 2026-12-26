import { describe, expect, it } from 'vitest'
import { buildChromeLaunchArgs } from '../console/chrome.js'
import { resolveColabConfig } from '../config/paths.js'
import { ConfigError } from '../errors.js'

describe('Colab 独立配置', () => {
  it('默认使用独立 9358 端口、独立 profile、代理与状态目录', () => {
    const config = resolveColabConfig({
      DEPLOYDECK_STATE_DIR: '/state/deploydeck',
      DEPLOYDECK_COLAB_CHROME_PROFILE: 'C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile',
    })
    expect(config.cdpPort).toBe(9358)
    expect(config.proxyUrl).toBe('http://127.0.0.1:10808')
    expect(config.colabUrl).toBe('https://colab.research.google.com/')
    expect(config.chromeProfileDir).toBe(
      'C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile',
    )
    expect(config.stateDir).toBe('/state/deploydeck/colab')
    expect(config.tunnelStateDir).toBe('/state/deploydeck/colab/tunnels')
    expect(config.cliBin.length).toBeGreaterThan(0)
  })

  it('环境变量可覆盖全部 Colab 配置项', () => {
    const config = resolveColabConfig({
      DEPLOYDECK_STATE_DIR: '/state/deploydeck',
      DEPLOYDECK_COLAB_CDP_PORT: '9558',
      DEPLOYDECK_COLAB_CHROME_PROFILE: 'D:\\colab\\profile',
      DEPLOYDECK_COLAB_PROXY_URL: 'http://127.0.0.1:7890',
      DEPLOYDECK_COLAB_CLI_BIN: '/opt/colab',
      DEPLOYDECK_COLAB_URL: 'https://colab.research.google.com/drive/abc',
      DEPLOYDECK_COLAB_CLI_TIMEOUT_MS: '15000',
    })
    expect(config).toMatchObject({
      cdpPort: 9558,
      chromeProfileDir: 'D:\\colab\\profile',
      proxyUrl: 'http://127.0.0.1:7890',
      cliBin: '/opt/colab',
      colabUrl: 'https://colab.research.google.com/drive/abc',
      cliTimeoutMs: 15000,
    })
  })

  it('WSL 下默认 profile 指向独立 Windows 本地目录，不与 AutoDL 共用', () => {
    const config = resolveColabConfig({
      DEPLOYDECK_STATE_DIR: '/state/deploydeck',
      WSL_DISTRO_NAME: 'Ubuntu-24.04',
    })
    expect(config.chromeProfileDir).toBe('C:\\Users\\ZQH12\\AppData\\Local\\colab-web\\chrome-profile')
    expect(config.chromeProfileDir).not.toContain('deploydeck\\chrome-profile')
  })

  it('非 WSL 下默认 profile 落在 Colab 状态子目录', () => {
    const config = resolveColabConfig({ DEPLOYDECK_STATE_DIR: '/state/deploydeck' })
    if (process.platform === 'linux' && config.chromeProfileDir.startsWith('C:\\')) {
      // 当前设备若正运行在 WSL 下，默认值按 WSL 路径断言。
      expect(config.chromeProfileDir).toContain('colab-web')
    } else {
      expect(config.chromeProfileDir).toBe('/state/deploydeck/colab/chrome-profile')
    }
  })

  it.each([
    ['DEPLOYDECK_COLAB_CDP_PORT', '0'],
    ['DEPLOYDECK_COLAB_CDP_PORT', 'abc'],
    ['DEPLOYDECK_COLAB_CDP_PORT', '70000'],
    ['DEPLOYDECK_COLAB_PROXY_URL', 'not-a-url'],
    ['DEPLOYDECK_COLAB_PROXY_URL', 'socks5://127.0.0.1:1080'],
    ['DEPLOYDECK_COLAB_URL', 'ftp://colab'],
    ['DEPLOYDECK_COLAB_CLI_TIMEOUT_MS', '0'],
    ['DEPLOYDECK_COLAB_CLI_TIMEOUT_MS', '1.5'],
  ])('非法配置 %s=%s 抛 ConfigError，不猜默认值', (name, value) => {
    expect(() => resolveColabConfig({ [name]: value })).toThrow(ConfigError)
  })
})

describe('Chrome 启动参数代理扩展', () => {
  it('不传 proxyServer 时输出与既有参数一致，且不含 headless/automation', () => {
    const withoutProxy = buildChromeLaunchArgs({
      profileDir: 'C:\\colab-profile',
      port: 9358,
      targetUrl: 'https://colab.research.google.com/',
      wsl: true,
    })
    expect(withoutProxy).not.toContain('--headless=new')
    expect(withoutProxy).not.toContain('--enable-automation')
    expect(withoutProxy.some((arg) => arg.startsWith('--proxy-server='))).toBe(false)
    expect(withoutProxy[0]).toBe('--remote-debugging-port=9358')
    expect(withoutProxy[withoutProxy.length - 1]).toBe('https://colab.research.google.com/')
  })

  it('传入 proxyServer 时附加 --proxy-server 且目标 URL 仍在最后', () => {
    const args = buildChromeLaunchArgs({
      profileDir: 'C:\\colab-profile',
      port: 9358,
      targetUrl: 'https://colab.research.google.com/',
      wsl: true,
      proxyServer: 'http://127.0.0.1:10808',
    })
    expect(args).toContain('--proxy-server=http://127.0.0.1:10808')
    expect(args).not.toContain('--headless=new')
    expect(args).not.toContain('--enable-automation')
    expect(args[args.length - 1]).toBe('https://colab.research.google.com/')
  })

  it('非法 proxyServer 抛 ConfigError', () => {
    expect(() =>
      buildChromeLaunchArgs({
        profileDir: 'C:\\colab-profile',
        port: 9358,
        targetUrl: 'https://colab.research.google.com/',
        proxyServer: '',
      }),
    ).toThrow(ConfigError)
    expect(() =>
      buildChromeLaunchArgs({
        profileDir: 'C:\\colab-profile',
        port: 9358,
        targetUrl: 'https://colab.research.google.com/',
        proxyServer: 'socks5://127.0.0.1:1080',
      }),
    ).toThrow(ConfigError)
  })
})
