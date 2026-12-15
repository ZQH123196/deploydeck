import { execSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { loginShellCommand, shellQuote } from './command.js'

describe('command：远程命令包装', () => {
  it('纯函数：命令原文包成交互 shell，单引号按 shell 规则转义', () => {
    expect(loginShellCommand('echo $NVM_DIR')).toBe(`bash -ic 'echo $NVM_DIR' 2>/dev/null`)
    expect(loginShellCommand(`echo 'a b'`)).toBe("bash -ic 'echo '\\''a b'\\''' 2>/dev/null")
    expect(shellQuote('a b')).toBe(`'a b'`)
  })

  it('真 bash 复核：包好的命令串还原出的原文与输入逐字一致', () => {
    const cases = [
      `echo 'a b'`,
      `echo "双引号"`,
      `printf '%s' 'x'`,
      `echo $PATH`,
      `echo 'a'"'"'b'`,
    ]
    for (const raw of cases) {
      const wrapped = loginShellCommand(`printf '%s\\n' ${shellQuote(raw)}`)
      const restored = execSync(wrapped, { encoding: 'utf8', shell: '/bin/bash' }).trimEnd()
      expect(restored).toBe(raw)
    }
  })
})
