import { resolve } from 'node:path'

/**
 * 判断本模块是不是被当脚本启动。
 *
 * 直接 `node main.js` 时看 `process.argv[1]`。pm2 经容器脚本启动，argv[1] 是容器，
 * 真实入口只在 `pm_exec_path` 里。漏判后模块什么都不做，进程却被 pm2 容器吊住。
 */
export function isMainModule(
  selfPath: string,
  argvEntryPath: string | undefined,
  pm2EntryPath: string | null,
): boolean {
  if (argvEntryPath !== undefined && resolve(argvEntryPath) === resolve(selfPath)) {
    return true
  }
  return pm2EntryPath !== null && resolve(pm2EntryPath) === resolve(selfPath)
}
