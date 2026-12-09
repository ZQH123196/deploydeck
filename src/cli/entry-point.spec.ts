import { describe, expect, it } from 'vitest'
import { isMainModule } from './entry-point.js'

describe('入口判定：本模块是不是被当脚本启动', () => {
  it('直接执行时认 argv[1]', () => {
    expect(isMainModule('/app/dist/cli/main.js', '/app/dist/cli/main.js', null)).toBe(true)
  })

  it('pm2 容器启动时认 pm_exec_path', () => {
    expect(
      isMainModule(
        '/app/dist/cli/main.js',
        '/usr/lib/node_modules/pm2/lib/ProcessContainerFork.js',
        '/app/dist/cli/main.js',
      ),
    ).toBe(true)
  })

  it('被别的模块 import 时不执行', () => {
    expect(isMainModule('/app/dist/cli/main.js', '/app/test/runner.js', null)).toBe(false)
  })
})
