import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import {
  buildClipboardIsolationScript,
  buildReadCopiedValueScript,
} from './clipboard-isolation.js'

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

function createSandbox() {
  const originalExecCommand = vi.fn((..._args: unknown[]) => true)
  const originalWriteText = vi.fn(async (_text: string) => undefined)
  const originalReadText = vi.fn(async () => 'host-clipboard-secret')
  const originalWrite = vi.fn(async (..._args: unknown[]) => undefined)
  const originalRead = vi.fn(async () => [])
  const clipboard = {
    writeText: originalWriteText,
    readText: originalReadText,
    write: originalWrite,
    read: originalRead,
  }
  const document = {
    activeElement: null as { readonly tagName: string; readonly value: string } | null,
    execCommand: originalExecCommand,
  }
  const navigator = { clipboard }
  const window: Record<string, unknown> = {}
  return {
    window,
    document,
    navigator,
    originalExecCommand,
    originalWriteText,
    originalReadText,
    originalWrite,
    originalRead,
  }
}

function runIsolation(env: ReturnType<typeof createSandbox>): void {
  const runner = new Function('window', 'document', 'navigator', buildClipboardIsolationScript())
  runner(env.window, env.document, env.navigator)
}

function readCopied(env: ReturnType<typeof createSandbox>): string | null {
  const runner = new Function('window', `return ${buildReadCopiedValueScript()}`)
  return runner(env.window) as string | null
}

describe('页面剪贴板隔离脚本', () => {
  it('execCommand(copy) 读取 textarea 值到页面内存，不调用原函数', () => {
    const env = createSandbox()
    runIsolation(env)
    env.document.activeElement = { tagName: 'TEXTAREA', value: 'ssh -p 22 root@host' }

    expect(env.document.execCommand('copy')).toBe(true)
    expect(env.window['__deploydeckCopied']).toBe('ssh -p 22 root@host')
    expect(env.originalExecCommand).not.toHaveBeenCalled()
    expect(readCopied(env)).toBe('ssh -p 22 root@host')
    expect(readCopied(env)).toBeNull()
  })

  it('execCommand(copy) 也支持 input 元素，cut 不写系统剪贴板，paste 不读系统剪贴板', () => {
    const env = createSandbox()
    runIsolation(env)
    env.document.activeElement = { tagName: 'INPUT', value: 'token' }
    expect(env.document.execCommand('cut')).toBe(true)
    expect(env.window['__deploydeckCopied']).toBe('token')
    expect(env.document.execCommand('paste')).toBe(false)
    expect(env.originalExecCommand).not.toHaveBeenCalled()
  })

  it('其他 execCommand 正常委托原函数', () => {
    const env = createSandbox()
    runIsolation(env)

    expect(env.document.execCommand('bold')).toBe(true)
    expect(env.originalExecCommand).toHaveBeenCalledWith('bold')
  })

  it('navigator.clipboard.writeText 只写页面内存，readText 不读宿主机剪贴板', async () => {
    const env = createSandbox()
    runIsolation(env)

    await env.navigator.clipboard.writeText('secret-value')
    expect(env.window['__deploydeckCopied']).toBe('secret-value')
    expect(env.originalWriteText).not.toHaveBeenCalled()

    await expect(env.navigator.clipboard.readText()).resolves.toBe('secret-value')
    expect(env.originalReadText).not.toHaveBeenCalled()
    await env.navigator.clipboard.write([])
    await env.navigator.clipboard.read()
    expect(env.originalWrite).not.toHaveBeenCalled()
    expect(env.originalRead).not.toHaveBeenCalled()
  })

  it('重复安装幂等，不替换已装的 execCommand 也不清空页面内存值', () => {
    const env = createSandbox()
    runIsolation(env)
    const hooked = env.document.execCommand
    env.window['__deploydeckCopied'] = 'kept'

    runIsolation(env)

    expect(env.document.execCommand).toBe(hooked)
    expect(env.window['__deploydeckCopied']).toBe('kept')
  })
})

describe('无宿主机剪贴板静态检查', () => {
  function collectProductionSources(dir: string): string[] {
    const files: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      if (entry.isDirectory()) {
        files.push(...collectProductionSources(fullPath))
      } else if (
        entry.isFile() &&
        /\.(?:cjs|js|mjs|ts|html)$/.test(entry.name) &&
        !entry.name.endsWith('.spec.ts')
      ) {
        files.push(fullPath)
      }
    }
    return files
  }

  function stripComments(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  }

  it('生产源码不含系统剪贴板命令或粘贴快捷键', () => {
    const forbidden = [
      /\bpbcopy\b/i,
      /\bpbpaste\b/i,
      /\bxclip\b/i,
      /\bxsel\b/i,
      /\bwl-copy\b/i,
      /\bwl-paste\b/i,
      /\bGet-Clipboard\b/i,
      /\bSet-Clipboard\b/i,
      /\bclip\.exe\b/i,
      /\b(?:Control|Ctrl|Meta)\s*\+\s*['"`]?[vV]\b/i,
      /\bShift\s*\+\s*Insert\b/i,
      /\bKeyV\b/,
    ]
    const violations: string[] = []
    for (const file of collectProductionSources(SOURCE_ROOT)) {
      const source = stripComments(readFileSync(file, 'utf8'))
      for (const pattern of forbidden) {
        if (pattern.test(source)) {
          violations.push(`${relative(SOURCE_ROOT, file)} 命中 ${String(pattern)}`)
        }
      }
    }
    expect(violations).toEqual([])
  })

  it('只有 clipboard-isolation 模块直接调用浏览器剪贴板接口', () => {
    const allowed = new Set(['console/clipboard-isolation.ts'])
    const directApiUse: string[] = []
    for (const file of collectProductionSources(SOURCE_ROOT)) {
      const source = stripComments(readFileSync(file, 'utf8'))
      if (/navigator\.clipboard|document\.execCommand/.test(source)) {
        const rel = relative(SOURCE_ROOT, file)
        if (!allowed.has(rel)) {
          directApiUse.push(rel)
        }
      }
    }
    expect(directApiUse).toEqual([])
  })
})
