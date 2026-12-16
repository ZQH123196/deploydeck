import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { ConfigError } from '../errors.js'
import { resolveTraceViewerRoot, startTraceViewerServer } from './trace-viewer.js'

const temporaryDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirs.splice(0).map(async (dir) => await rm(dir, { recursive: true, force: true })),
  )
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'deploydeck-trace-viewer-'))
  temporaryDirs.push(dir)
  return dir
}

describe('trace 查看服务：只读、只打印 URL、不启动浏览器或 opener', () => {
  it('静态资源来自锁定 playwright-core，且存在 index.html', async () => {
    const root = resolveTraceViewerRoot()
    const html = await readFile(join(root, 'index.html'), 'utf8')
    expect(html).toContain('Playwright Trace Viewer')
  })

  it('只监听 127.0.0.1，根路径重定向到当前 trace，资源与 zip 可读，其它文件不可读', async () => {
    const dir = await tempDir()
    const traceFile = join(dir, 'trace.zip')
    const siblingSecret = join(dir, 'secret.txt')
    await writeFile(traceFile, 'fake-trace-zip-content-0123456789', 'utf8')
    await writeFile(siblingSecret, 'do-not-serve-this', 'utf8')

    const server = await startTraceViewerServer({ traceFile, port: 0 })
    try {
      expect(server.host).toBe('127.0.0.1')
      expect(server.url.startsWith('http://127.0.0.1:')).toBe(true)
      const origin = `http://127.0.0.1:${String(server.port)}`

      const root = await fetch(`${origin}/`, { redirect: 'manual' })
      expect(root.status).toBe(302)
      const location = root.headers.get('location')
      expect(location).toMatch(/^\/trace\/index\.html\?trace=file%3Fpath%3D/)

      const page = await fetch(server.url)
      expect(page.status).toBe(200)
      expect(page.headers.get('content-security-policy')).toContain("default-src 'self'")
      expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
      expect(await page.text()).toContain('Playwright Trace Viewer')

      // Host 头必须是本机回环地址，防 DNS rebinding；localhost 同样可用。
      const evilHost = await rawGet({
        port: server.port,
        path: '/',
        host: 'evil.example',
      })
      expect(evilHost.status).toBe(403)
      expect(evilHost.body).not.toContain('Playwright')
      const localhostHost = await rawGet({
        port: server.port,
        path: '/',
        host: `localhost:${String(server.port)}`,
      })
      expect(localhostHost.status).toBe(302)

      const traceResponse = await fetch(
        `${origin}/trace/file?path=${encodeURIComponent(traceFile)}`,
      )
      expect(traceResponse.status).toBe(200)
      expect(traceResponse.headers.get('content-type')).toBe('application/zip')
      expect(traceResponse.headers.get('content-security-policy')).toBe('sandbox')
      expect(traceResponse.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await traceResponse.text()).toBe('fake-trace-zip-content-0123456789')

      const rangeResponse = await fetch(
        `${origin}/trace/file?path=${encodeURIComponent(traceFile)}`,
        { headers: { range: 'bytes=0-3' } },
      )
      expect(rangeResponse.status).toBe(206)
      expect(rangeResponse.headers.get('content-range')).toBe('bytes 0-3/33')
      expect(await rangeResponse.text()).toBe('fake')

      const secretResponse = await fetch(
        `${origin}/trace/file?path=${encodeURIComponent(siblingSecret)}`,
      )
      expect(secretResponse.status).toBe(403)
      expect(await secretResponse.text()).not.toContain('do-not-serve-this')

      const traversal = await fetch(`${origin}/trace/..%2F..%2Fpackage.json`)
      expect([403, 404]).toContain(traversal.status)

      const missing = await fetch(`${origin}/trace/not-there.js`)
      expect(missing.status).toBe(404)

      const badMethod = await fetch(`${origin}/`, { method: 'POST' })
      expect(badMethod.status).toBe(405)

      const head = await fetch(`${origin}/missing`, { method: 'HEAD' })
      expect(head.status).toBe(404)
      expect(await head.text()).toBe('')
      expect(head.headers.get('content-length')).not.toBe('0')
    } finally {
      await server.close()
    }
  })

  it('trace 文件不存在时直接报 ConfigError，不启动监听', async () => {
    const dir = await tempDir()
    await expect(
      startTraceViewerServer({ traceFile: join(dir, 'missing.zip') }),
    ).rejects.toBeInstanceOf(ConfigError)
  })
})

async function rawGet(options: {
  readonly port: number
  readonly path: string
  readonly host: string
}): Promise<{ readonly status: number; readonly body: string }> {
  return await new Promise((resolvePromise, rejectPromise) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        path: options.path,
        method: 'GET',
        headers: { host: options.host },
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
        })
        response.on('end', () => {
          resolvePromise({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
      },
    )
    request.on('error', rejectPromise)
    request.end()
  })
}

async function collectFiles(directory: string, pattern: RegExp): Promise<string[]> {
  const found: string[] = []
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const fullPath = join(directory, entry.name)
    if (entry.isDirectory()) {
      found.push(...(await collectFiles(fullPath, pattern)))
    } else if (pattern.test(entry.name)) {
      found.push(fullPath)
    }
  }
  return found
}

describe('防回归：仓内文档/脚本不得再推荐会自动开窗的 Trace Viewer 入口', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
  const forbiddenPatterns: readonly RegExp[] = [
    /playwright\s+show-trace/i,
    /show-trace\s+--(?:port|host)\b/i,
    /\bshow-trace\b/i,
  ]
  const forbiddenViewerCodePatterns: readonly RegExp[] = [
    /node:child_process/,
    /from\s+['"]child_process['"]/,
    /require\(['"]child_process['"]\)/,
    /xdg-open/i,
    /wslview/i,
    /powershell/i,
    /explorer\.exe/i,
    /Start-Process/i,
    /openTraceInBrowser/i,
    /show-trace/i,
  ]

  it('docs/README/scripts/e2e/src 不包含会触发系统 opener 或可见窗口的用法', async () => {
    const docs = await collectFiles(join(repoRoot, 'docs'), /\.md$/)
    const scripts = await collectFiles(join(repoRoot, 'scripts'), /\.(?:ts|mjs|js|md)$/)
    const e2e = await collectFiles(join(repoRoot, 'e2e'), /\.(?:ts|md)$/)
    const src = (await collectFiles(join(repoRoot, 'src'), /\.ts$/)).filter(
      (file) => !file.endsWith('trace-viewer.spec.ts'),
    )
    const files = [
      ...docs,
      ...scripts,
      ...e2e,
      ...src,
      join(repoRoot, 'README.md'),
      join(repoRoot, 'package.json'),
    ]
    const violations: string[] = []
    for (const file of files) {
      const text = await readFile(file, 'utf8')
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(text)) {
          violations.push(`${relative(repoRoot, file)} 命中 ${pattern.source}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('安全查看实现与启动脚本不碰子进程/opener，文档指向 scripts/serve-trace.ts', async () => {
    const viewerSource = await readFile(join(repoRoot, 'src/console/trace-viewer.ts'), 'utf8')
    const scriptSource = await readFile(join(repoRoot, 'scripts/serve-trace.ts'), 'utf8')
    for (const [name, text] of [
      ['src/console/trace-viewer.ts', viewerSource],
      ['scripts/serve-trace.ts', scriptSource],
    ] as const) {
      for (const pattern of forbiddenViewerCodePatterns) {
        expect(pattern.test(text), `${name} 不应命中 ${pattern.source}`).toBe(false)
      }
    }
    const operations = await readFile(join(repoRoot, 'docs/OPERATIONS.md'), 'utf8')
    const playwrightRef = await readFile(
      join(repoRoot, 'docs/refs/playwright/README.md'),
      'utf8',
    )
    expect(operations).toContain('scripts/serve-trace.ts')
    expect(playwrightRef).toContain('scripts/serve-trace.ts')
    expect(operations).toContain('不自动')
    expect(playwrightRef).toContain('不自动')
  })
})
