import { writeJson, writeLine } from '../output.js'
import { killServiceCommand, readServicePages } from '../service-client.js'
import { formatRunningFor } from '../../service/page-coordinator.js'
import type { CommandContext } from './shared.js'

/**
 * `pages` 与 `kill`：服务运维面的两个只读/一次性入口。
 *
 * 判据（ADR-0005 第 5、6 条）：
 * - `pages` 只读标签页清单，不导航、不新建、不关页。
 * - `kill` 中止当前占用控制台页面的命令或执行；没有占用者时什么也不做。
 *
 * 两条命令都直接调服务端点，不进 `/v1/exec`：它们不驱动页面，不该占用页面。
 */

export async function runPagesCommand(context: CommandContext, serviceUrl: string): Promise<void> {
  const inventory = await readServicePages(serviceUrl)
  if (context.json) {
    writeJson(context.deps.stdout, inventory)
    return
  }
  if (!inventory.chromeRunning) {
    writeLine(context.deps.stdout, 'Chrome 没在运行，没有标签页。')
    return
  }
  writeLine(context.deps.stdout, `Chrome 在运行，共 ${String(inventory.pages.length)} 个标签页：`)
  for (const page of inventory.pages) {
    const marker = page.servicePage ? '*' : ' '
    writeLine(context.deps.stdout, `${marker} ${page.id}  ${page.url}  ${page.title}`)
  }
  if (inventory.pages.some((page) => page.servicePage)) {
    writeLine(context.deps.stdout, '* 是服务持有的控制台页面。')
  }
}

export async function runKillCommand(context: CommandContext, serviceUrl: string): Promise<void> {
  const result = await killServiceCommand(serviceUrl)
  if (context.json) {
    writeJson(context.deps.stdout, result)
    return
  }
  if (result.occupant === null) {
    writeLine(context.deps.stdout, '当前没有命令占用控制台页面。')
    return
  }
  writeLine(
    context.deps.stdout,
    `已中止 ${result.occupant.name}（已运行 ${formatRunningFor(Date.now() - result.occupant.startedAtMs)}）。`,
  )
}
