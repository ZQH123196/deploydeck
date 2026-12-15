#!/usr/bin/env node
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { Command, CommanderError } from 'commander'
import {
  ConfigError,
  DeploydeckError,
  EXIT_BUSINESS_FAILURE,
  EXIT_HUMAN_REQUIRED,
  EXIT_OK,
  NotImplementedError,
  type ExitCode,
} from '../errors.js'
import type { CommandOutcomeHint } from '../logging/command-journal.js'
import { createRealCliDependencies, type CliDependencies } from './dependencies.js'
import { DEFAULT_PLAN_GUARD_INTERVAL_MINUTES, runPlanGuardCommand } from './commands/plan-guard.js'
import {
  DEFAULT_IDLE_GUARD_INTERVAL_MINUTES,
  runIdleGuardCommand,
} from './commands/idle-guard.js'
import type { CommandContext } from './commands/shared.js'
import { runLoginCommandWithDependencies } from './commands/login.js'
import { runMcpCommand } from './commands/mcp.js'
import { DEFAULT_LOGIN_TIMEOUT_SECONDS } from '../console/login.js'
import { DEFAULT_TERM } from '../ssh/shell-channel.js'
import type { PowerOnMode } from '../console/ports.js'
import type { PowerAction } from './commands/power.js'
import { runPowerCommand } from './commands/power.js'
import { runProbeCommand } from './commands/probe.js'
import { runAddressesCommand } from './commands/addresses.js'
import { runSwitchCommand } from './commands/switch.js'
import { runCredsCommand } from './commands/creds.js'
import { runTunnel } from './commands/tunnel.js'
import { runPlanCreateCommand, runPlanShowCommand } from './commands/plan.js'
import { runProfileListCommand } from './commands/profile-list.js'
import { runRunCommand } from './commands/run.js'
import { runShellCommand } from './commands/shell.js'
import { readPositiveIntegerOption } from './commands/shared.js'
import { runStatusCommand } from './commands/status.js'
import { runTeardownCommand } from './commands/teardown.js'
import { writeLine } from './output.js'
import { acquireCliLock, isProcessAlive, type CliLockHandle } from '../state/cli-lock.js'
import { runServiceStatusCommand } from './commands/service.js'
import { runKillCommand, runPagesCommand } from './commands/service-inspect.js'
import { runViaService } from './service-client.js'
import { readPm2ExecPath, resolveServiceUrl } from '../config/paths.js'
import { isMainModule } from './entry-point.js'

const require = createRequire(import.meta.url)
const pkg = require('../../package.json') as { version: string }

/**
 * CLI 入口。
 *
 * 本文件只做参数解析、输出与退出码映射。命令的业务逻辑在 `commands/`，
 * 外部依赖在 `dependencies.ts` 注入。
 *
 * 退出码：0 成功、1 业务失败、2 需要人工。错误的 `exitCode` 由错误类自带，
 * 这里只做透传，不另建映射表。
 */

/** 读 `--json`。它既可写在根命令上，也可写在具体命令上；两处都认。 */
function isJsonMode(command: Command): boolean {
  let current: Command | null = command
  while (current !== null) {
    if (current.opts()['json'] === true) {
      return true
    }
    current = current.parent
  }
  return false
}

/** 给叶子命令加 `--json`。根命令也有同一选项，位置不同都要能识别。 */
function withJsonOption(command: Command): Command {
  return command.option('--json', '输出机器可读 JSON')
}

function contextOf(deps: CliDependencies, command: Command): CommandContext {
  return { deps, json: isJsonMode(command) }
}

function registerProfileCommands(program: Command, deps: CliDependencies): void {
  const profileCommand = program.command('profile').description('查看部署配置')
  withJsonOption(profileCommand.command('list').description('列出全部部署配置')).action(
    async (_options: unknown, command: Command) => {
      await runProfileListCommand(contextOf(deps, command))
    },
  )
}

function registerPlanCommands(program: Command, deps: CliDependencies): void {
  const planCommand = program.command('plan').description('管理部署计划')

  withJsonOption(
    planCommand
      .command('create')
      .description('创建一份计划。给出使用时长与预算上限。')
      .requiredOption('--profile <id>', '部署配置 id')
      .option('--ttl <minutes>', '覆盖配置里的可用分钟数')
      .option('--budget <yuan>', '覆盖配置里的预算上限'),
  ).action(
    async (
      commandOptions: { readonly profile: string; readonly ttl?: string; readonly budget?: string },
      command: Command,
    ) => {
      await runPlanCreateCommand(contextOf(deps, command), commandOptions)
    },
  )

  withJsonOption(
    planCommand
      .command('show [planId]')
      .description('查看计划。不带参数时列出全部生效计划，带参数时显示单份。')
      .option('--balance', '读取账户余额。不带时输出里明确写「余额未读取」'),
  ).action(
    async (
      planId: string | undefined,
      commandOptions: { readonly balance?: boolean },
      command: Command,
    ) => {
      await runPlanShowCommand(contextOf(deps, command), planId, {
        balance: commandOptions.balance === true,
      })
    },
  )

  planCommand
    .command('extend <planId>')
    .description('延长计划。必须显式调用。')
    .requiredOption('--minutes <n>', '延长的分钟数')
    .action(() => {
      throw new NotImplementedError('plan extend：计划续期尚未实现')
    })
}

function registerRunCommands(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('run-deploy')
      .description('发起一次执行：在生效计划下获取实例并准备 SSH。用 --plan 指定计划，或用 --profile 找该配置的生效计划。')
      .option('--plan <planId>', '计划 id')
      .option('--profile <profileId>', '部署配置 id。只在已有生效计划时可用')
      .option(
        '--create-plan',
        '允许 --profile 在没有生效计划时新建一份。显式授权开关，默认不建',
      )
      .option('--run-id <id>', '指定执行 id。测试注入固定值用；默认由 CLI 生成'),
  ).action(
    async (
      commandOptions: {
        readonly plan?: string
        readonly profile?: string
        readonly runId?: string
        readonly createPlan?: boolean
      },
      command: Command,
    ) => {
      await runRunCommand(contextOf(deps, command), {
        ...(commandOptions.plan === undefined ? {} : { plan: commandOptions.plan }),
        ...(commandOptions.profile === undefined ? {} : { profile: commandOptions.profile }),
        ...(commandOptions.runId === undefined ? {} : { runId: commandOptions.runId }),
        createPlan: commandOptions.createPlan === true,
      })
    },
  )

  withJsonOption(program.command('status').description('查看生效计划、实例状态与花费')).action(
    async (_options: unknown, command: Command) => {
      await runStatusCommand(contextOf(deps, command))
    },
  )

  withJsonOption(
    program.command('teardown <planId>').description('销毁计划绑定的实例，并确认实例消失'),
  ).action(async (planId: string, _options: unknown, command: Command) => {
    await runTeardownCommand(contextOf(deps, command), planId)
  })

  withJsonOption(
    program
      .command('plan-guard')
      .description('计划层守护：巡检过期计划、预算熔断与账户余额。生产随服务运行，CLI 只保留 --once 排障')
      .option(
        '--interval-minutes <n>',
        '巡检间隔分钟数',
        String(DEFAULT_PLAN_GUARD_INTERVAL_MINUTES),
      )
      .option('--once', '只巡一轮就退出，供测试与人工排查用'),
  ).action(
    async (
      commandOptions: { readonly intervalMinutes?: string; readonly once?: boolean },
      command: Command,
    ) => {
      const intervalMinutes = readPositiveIntegerOption(
        commandOptions.intervalMinutes ?? String(DEFAULT_PLAN_GUARD_INTERVAL_MINUTES),
        '--interval-minutes',
      )
      await runPlanGuardCommand(contextOf(deps, command), {
        intervalMinutes,
        once: commandOptions.once === true,
      })
    },
  )

  withJsonOption(
    program
      .command('idle-guard')
      .description('有卡机闲置停机：pm2 日志停了就停机。生产随服务运行，CLI 只保留 --once 排障')
      .option(
        '--interval-minutes <n>',
        '巡检间隔分钟数',
        String(DEFAULT_IDLE_GUARD_INTERVAL_MINUTES),
      )
      .option('--once', '只巡一轮就退出，供测试与人工排查用'),
  ).action(
    async (
      commandOptions: { readonly intervalMinutes?: string; readonly once?: boolean },
      command: Command,
    ) => {
      const intervalMinutes = readPositiveIntegerOption(
        commandOptions.intervalMinutes ?? String(DEFAULT_IDLE_GUARD_INTERVAL_MINUTES),
        '--interval-minutes',
      )
      await runIdleGuardCommand(contextOf(deps, command), {
        intervalMinutes,
        once: commandOptions.once === true,
      })
    },
  )

  program.command('ledger').description('查看账本').action(() => {
    throw new NotImplementedError('ledger：账本读取命令尚未实现，请直接读状态目录的 ledger.jsonl')
  })
}

/**
 * `shell`：连到运行中实例的交互式终端。
 *
 * 两种形态：只给实例 ID 即开交互式 shell；给 `--` 之后的命令即跑一条命令。
 * 终端流直接取自 `process`，不经注入的输出抽象：交互形态必须把远端字节原样写进真实终端，
 * 非交互形态的人读输出也是完整输出，同样直连真实终端。
 *
 * 子命令描述里的「在 PTY 里执行」是错的：非交互形态走 `exec`，不开 PTY。
 */
function registerShellCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('shell <instanceId> [command...]')
      .description(
        '连到运行中实例的交互式终端。给 -- 之后的命令时用登录 shell 执行该命令并返回退出码。',
      )
      .option('--term <term>', '终端类型，写进远端 $TERM', DEFAULT_TERM),
  ).action(
    async (
      instanceId: string,
      commandParts: readonly string[],
      commandOptions: { readonly term?: string },
      command: Command,
    ) => {
      await runShellCommand(
        contextOf(deps, command),
        {
          instanceId,
          command: commandParts.length === 0 ? null : commandParts.join(' '),
          term: commandOptions.term ?? DEFAULT_TERM,
        },
        deps.terminalStreams,
      )
    },
  )
}

/**
 * `power`：开机或关机，输出动作结束后的控制台终态。
 *
 * action 只做参数解析与调用命令函数。装配、路径、knownHosts 都在 `dependencies.ts`。
 */
function registerPowerCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('power <instanceId>')
      .description('开机或关机，并核实终态')
      .option('--on', '开机')
      .option('--off', '关机')
      .option('--gpu', '以有卡形态开机')
      .option('--no-gpu', '以无卡形态开机')
      .option('--profile <id>', '目标形态取自这份部署配置'),
  ).action(
    async (
      instanceId: string,
      commandOptions: {
        readonly on?: boolean
        readonly off?: boolean
        readonly gpu?: boolean
        readonly profile?: string
      },
      command: Command,
    ) => {
      await runPowerCommand(contextOf(deps, command), readPowerOptions(instanceId, commandOptions))
    },
  )
}

/**
 * `switch`：把实例切到指定的开机形态（关机 → 开机 → 复验）。
 *
 * 不加确认：`switch` 的用途就是切换形态，多一次确认只是多一次按键。
 */
function registerSwitchCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('switch <instanceId>')
      .description('把实例切到指定开机形态：关机 → 开机 → 复验')
      .option('--gpu', '切到有卡形态')
      .option('--no-gpu', '切到无卡形态'),
  ).action(
    async (
      instanceId: string,
      commandOptions: { readonly gpu?: boolean },
      command: Command,
    ) => {
      const targetMode = readTargetMode(commandOptions)
      await runSwitchCommand(contextOf(deps, command), { instanceId, targetMode })
    },
  )
}

/**
 * `probe`：确认一台实例能不能连上并执行一条命令。
 *
 * action 只做参数解析与调用命令函数。会话装配、证据目录都在 `dependencies.ts`。
 */
function registerProbeCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('probe <instanceId>')
      .description('确认实例能不能连上并执行一条命令。不建计划、不改实例状态'),
  ).action(async (instanceId: string, _options: unknown, command: Command) => {
    await runProbeCommand(contextOf(deps, command), { instanceId })
  })
}

/**
 * `addresses`：读一台运行中实例的平台入口地址。
 *
 * action 只做参数解析与调用命令函数。会话装配与证据目录都在 `dependencies.ts`。
 */
function registerAddressesCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('addresses <instanceId>')
      .description('读实例的平台入口地址（AutoDL 的 6006 / 6008 公网域名）。不建计划、不改实例状态'),
  ).action(async (instanceId: string, _options: unknown, command: Command) => {
    await runAddressesCommand(contextOf(deps, command), { instanceId })
  })
}

/**
 * `creds`：读实例的 SSH 登录信息。密码只出现在 stdout。
 *
 * `--json` 无额外限制；人读模式要求 stdout 是终端，否则拒绝（退出码 2），
 * 免得 `creds <id> >> ops.log` 把明文密码写进磁盘。
 */
function registerCredsCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('creds <instanceId>')
      .description('读取实例的 SSH 登录信息（主机、端口、用户、密码）'),
  ).action(async (instanceId: string, _options: unknown, command: Command) => {
    await runCredsCommand(
      contextOf(deps, command),
      { instanceId },
      async ({ logDir }) => {
        return await deps.openCredentials({ logDir })
      },
      // 真实终端判断必须用 `process.stdout`：`deps.stdout` 只是应用层的写出口，没有 tty 概念。
      process.stdout,
    )
  })
}

/**
 * `tunnel`：把实例的远端端口转发到本机回环。
 *
 * action 只做参数解析与调用命令函数。信号处理是本命令自己的运行期依赖，在这里就地给出；
 * SSH、凭据与端口占用判定全部走 `deps.openForward` 这一次控制台会话，
 * 不在这里出现 `forwardPortWithSsh2`、`readSshCredentials`、`createKnownHosts`、
 * 也不出现端口预检：预检的两次 `listen` 之间端口会被抢走，构不成判据。
 */
function registerTunnelCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('tunnel <instanceId>')
      .description('把实例的远端端口转发到本机回环，前台运行直到 Ctrl+C')
      .requiredOption('--ports <local:remote>', '端口对，形如 6006:6006'),
  ).action(
    async (
      instanceId: string,
      commandOptions: { readonly ports: string },
      command: Command,
    ) => {
      await runTunnel(
        contextOf(deps, command),
        { instanceId, portsSpec: commandOptions.ports },
        {
          openForward: async (request) => await deps.openForward(request),
          onSignal: registerSignalHandler,
        },
      )
    },
  )
}

function registerLoginCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('login')
      .description('打开专用 Chrome 窗口，等待登录完成')
      .option('--timeout <seconds>', '等待登录完成的秒数', String(DEFAULT_LOGIN_TIMEOUT_SECONDS)),
  ).action(
    async (commandOptions: { readonly timeout?: string }, command: Command) => {
      const timeoutSeconds = readPositiveIntegerOption(
        commandOptions.timeout ?? String(DEFAULT_LOGIN_TIMEOUT_SECONDS),
        '--timeout',
      )
      await runLoginCommandWithDependencies(contextOf(deps, command), { timeoutSeconds })
    },
  )
}

function registerMcpCommand(program: Command, deps: CliDependencies): void {
  program
    .command('mcp')
    .description('把内嵌的 Playwright MCP 挂到标准输入输出上，供 agent 驱动同一个控制台')
    .action(async (_options: unknown, command: Command) => {
      await runMcpCommand(contextOf(deps, command))
    })
}

export function buildProgram(deps: CliDependencies): Command {
  const program = new Command()
  program
    .name('deploydeck')
    .description('声明式部署执行内核：按计划创建容器、部署项目、验证产物、销毁容器。')
    .version(pkg.version, '-v, --version', '打印版本号')
    .option('--json', '输出机器可读 JSON')
    .exitOverride()
    .configureOutput({
      // 输出全部经注入的流：测试才能断言 stdout 与 stderr。
      writeOut: (text: string) => {
        deps.stdout.write(text)
      },
      writeErr: (text: string) => {
        deps.stderr.write(text)
      },
    })

  registerProfileCommands(program, deps)
  registerPlanCommands(program, deps)
  registerRunCommands(program, deps)
  registerShellCommand(program, deps)
  registerPowerCommand(program, deps)
  registerSwitchCommand(program, deps)
  registerProbeCommand(program, deps)
  registerAddressesCommand(program, deps)
  registerCredsCommand(program, deps)
  registerTunnelCommand(program, deps)
  registerLoginCommand(program, deps)
  registerMcpCommand(program, deps)
  registerServiceCommand(program, deps)
  registerInspectCommands(program, deps)

  return program
}

/** `pages` 与 `kill`：服务运维面。两条都不驱动页面。 */
function registerInspectCommands(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program.command('pages').description('列出浏览器标签页。只读，不导航'),
  ).action(async (_options: unknown, command: Command) => {
    await runPagesCommand(contextOf(deps, command), resolveServiceUrl())
  })
  withJsonOption(
    program.command('kill').description('中止当前占用控制台页面的命令或执行'),
  ).action(async (_options: unknown, command: Command) => {
    await runKillCommand(contextOf(deps, command), resolveServiceUrl())
  })
}

/** `service status`：常驻服务的运维面。启停归 pm2。 */
function registerServiceCommand(program: Command, deps: CliDependencies): void {
  withJsonOption(
    program
      .command('service')
      .description('常驻服务：启停归 pm2，这里只查状态')
      .command('status')
      .description('常驻服务：运行状态、地址与版本'),
  ).action(async (_options: unknown, command: Command) => {
    await runServiceStatusCommand(contextOf(deps, command), resolveServiceUrl())
  })
}

/**
 * 把 `power` 的命令行选项收成命令接口。
 *
 * 判据：`--on` 与 `--off` 必选其一、且只能给一个。两者都给或都不给都是参数错误，
 * 由 `ConfigError` 报出来，不在命令内部猜一个默认动作。
 */
function readPowerOptions(
  instanceId: string,
  options: {
    readonly on?: boolean
    readonly off?: boolean
    readonly gpu?: boolean
    readonly profile?: string
  },
): {
  readonly instanceId: string
  readonly action: PowerAction
  readonly profileId: string | null
  readonly modeOverride: PowerOnMode | null
} {
  const hasOn = options.on === true
  const hasOff = options.off === true
  if (hasOn === hasOff) {
    throw new ConfigError('必须且只能给出 --on 或 --off 其中之一。')
  }
  const modeOverride = readOptionalTargetMode(options)
  return {
    instanceId,
    action: hasOn ? 'on' : 'off',
    profileId: options.profile === undefined ? null : options.profile,
    modeOverride,
  }
}

/**
 * 读出形态开关。
 *
 * commander 把任何 `--no-` 前缀的开关解析成「某个布尔取反」，`--no-gpu` 得到的是
 * `gpu: false`，`opts()` 里**没有** `noGpu` 键。所以这三个字段只能这样读：
 *
 * | 命令行 | `gpu` | 含义 |
 * |---|---|---|
 * | 都不给 | `undefined` | 没覆盖 |
 * | `--gpu` | `true` | 有卡 |
 * | `--no-gpu` | `false` | 无卡 |
 *
 * 判据：`false` 与 `undefined` 必须分开判。把 `false` 当「没给」会让 `--no-gpu`
 * 静默失效；把两者合并会让「都不给」被当成无卡。
 *
 * 这条约束顺带说明「两个都给」是不存在的状态：`--gpu --no-gpu` 里后者覆盖前者，
 * `opts()` 只剩一个 `gpu`。要拒绝这种写法只能在解析后自己扫原始 argv。
 */
function readOptionalTargetMode(options: { readonly gpu?: boolean }): PowerOnMode | null {
  if (options.gpu === true) {
    return 'gpu'
  }
  return options.gpu === false ? 'no-gpu' : null
}

/** `switch` 的目标形态必选。不给即参数错误：切换必须有目标，不能猜。 */
function readTargetMode(options: { readonly gpu?: boolean }): PowerOnMode {
  const targetMode = readOptionalTargetMode(options)
  if (targetMode === null) {
    throw new ConfigError('必须给出 --gpu 或 --no-gpu 其中之一：切换需要明确的目标形态。')
  }
  return targetMode
}

/** 注册信号监听。返回的 `dispose` 能安全地重复调用。 */
function registerSignalHandler(signal: NodeJS.Signals, handler: () => void): () => void {
  process.on(signal, handler)
  let disposed = false
  return () => {
    if (disposed) {
      return
    }
    disposed = true
    process.off(signal, handler)
  }
}

/** 退出码映射。命令抛出的错误自带 `exitCode`，这里只透传。 */
function reportError(deps: CliDependencies, error: unknown): ExitCode {
  if (error instanceof DeploydeckError) {
    // 稳定错误码打在行首。退出码只有三个值，区分不了「预算不足」与「脚本失败」，
    // 机器读者按码分叉，不解析中文消息（docs/OPERATIONS.md 第 7.3 节）。
    writeLine(deps.stderr, `[${error.code}] ${error.message}`)
    return error.exitCode
  }
  if (error instanceof CommanderError) {
    if (error.exitCode === 0) {
      return EXIT_OK
    }
    // 给了没有动作的命令组（例如只写 `plan`）时，commander 已经把用法打出来了。
    // 这不是参数写错，只是少了子命令；退出码按 commander 的裁决，不再补错误信息。
    if (error.code === 'commander.help') {
      return EXIT_BUSINESS_FAILURE
    }
    // commander 已经把原始参数错误写到 stderr；补一条中文提示，避免只看到英文原文。
    writeLine(deps.stderr, '参数错误。用 --help 查看全部命令与参数。')
    return EXIT_BUSINESS_FAILURE
  }
  if (error instanceof Error) {
    writeLine(deps.stderr, `[UNEXPECTED] ${error.message}`)
    writeLine(deps.stderr, error.stack ?? '')
    return EXIT_BUSINESS_FAILURE
  }
  writeLine(deps.stderr, `[UNEXPECTED] ${String(error)}`)
  return EXIT_BUSINESS_FAILURE
}

/**
 * 跑一条命令并返回退出码。
 *
 * 不调用 `process.exit`：测试直接读返回值；可执行入口把返回值写进 `process.exitCode`，
 * 让 stdout/stderr 有机会冲刷完。
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDependencies,
): Promise<ExitCode> {
  // 单实例：deploydeck 同时只能跑一个进程。只读帮助与版本不需要锁。
  const needsSingletonLock = !isPassThroughOnly(argv)
  let lock: CliLockHandle | null = null
  try {
    if (needsSingletonLock) {
      lock = await acquireCliLock({
        lockPath: join(deps.stateDir, 'locks', 'cli.lock'),
        holder: {
          pid: process.pid,
          startedAt: new Date(deps.clock.now()).toISOString(),
          command: `deploydeck ${argv.join(' ')}`.slice(0, 200),
        },
        isProcessAlive,
      })
    }
    return await executeCommand(argv, deps)
  } catch (error: unknown) {
    // 取锁失败也走同一条错误出口：它带 exitCode 与稳定错误码。
    return reportError(deps, error)
  } finally {
    await lock?.release()
  }
}

/**
 * 执行一条命令并返回退出码。不取锁、不管进程形态。
 *
 * 两种调用方：本进程直接执行（`runCli`）与常驻服务。
 * 服务可以并发执行命令，每一条都有自己的控制台标签页，不需要再取一次单实例锁。
 *
 * 命令记录（ADR-0006）包在这里：开始行落盘后才执行，收尾后写结束行。
 * 本地与服务都经过这个函数，所以记录只有一个出口。
 */
export async function executeCommand(
  argv: readonly string[],
  deps: CliDependencies,
  options: { readonly cwd?: string } = {},
): Promise<ExitCode> {
  const journal = deps.commandJournal
  await journal?.begin({
    command: firstPositional(argv),
    argv,
    cwd: options.cwd ?? process.cwd(),
  })
  let exitCode: ExitCode
  let failure: unknown
  let hint: CommandOutcomeHint | undefined
  try {
    const program = buildProgram(deps)
    await program.parseAsync(['node', 'deploydeck', ...argv])
    exitCode = EXIT_OK
  } catch (error: unknown) {
    failure = error
    exitCode = reportError(deps, error)
    // 参数错误是用法错误，不是崩溃。放进记录要能一眼分清。
    if (error instanceof CommanderError && exitCode !== EXIT_OK) {
      hint = { outcome: 'failed', detail: error.message }
    }
  }
  await journal?.finish({
    exitCode,
    ...(failure === undefined ? {} : { error: failure }),
    ...(hint === undefined ? {} : { hint }),
  })
  return exitCode
}

/** 模块被当脚本执行时才启动。被测试 import 时不执行。 */
function isEntryPoint(): boolean {
  return isMainModule(fileURLToPath(import.meta.url), process.argv[1], readPm2ExecPath())
}

if (isEntryPoint()) {
  const exitCode = await runEntryPoint(process.argv.slice(2))
  process.exitCode = exitCode
  // pm2 的容器脚本会吊住 IPC 通道：只设 exitCode 进程不退，退出码与重启都不会发生。
  if (readPm2ExecPath() !== null) {
    await Promise.all([flushStream(process.stdout), flushStream(process.stderr)])
    process.exit(exitCode)
  }
}

/** 等一段输出写完。 */
async function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  await new Promise<void>((resolve) => {
    stream.write('', () => resolve())
  })
}

/**
 * 可执行入口的进程形态选择。
 *
 * 判据：
 * - `service`、帮助与版本只读，在本进程执行，不取单实例锁。
 * - `mcp` 是 stdio 服务端，不能经 HTTP；它在本进程执行并取单实例锁。
 * - 其余命令一律交给常驻服务：CLI 只是客户端，不自己碰浏览器。
 * - 服务连不上就报错：进程生命周期归 pm2，不自己 spawn。
 *   本地执行会重新出现两个进程共用一个浏览器页面的老问题。
 */
async function runEntryPoint(argv: readonly string[]): Promise<ExitCode> {
  // 本地执行只用于 service / mcp / 帮助：一律不抢前台。login 走服务，由服务单独放开。
  const deps = createRealCliDependencies({ pageBinding: 'shared', backgroundLaunch: true })
  const commandName = firstPositional(argv)
  // 只读与运维入口不驱动页面，不必经过 `/v1/exec`。
  const localCommands: ReadonlySet<string> = new Set(['service', 'pages', 'kill'])
  if (argv.length === 0 || isPassThroughOnly(argv) || localCommands.has(commandName)) {
    return await executeCommand(argv, deps)
  }
  if (commandName === 'mcp') {
    return await runCli(argv, deps)
  }
  try {
    const code = await runViaService({
      baseUrl: resolveServiceUrl(),
      argv,
      cwd: process.cwd(),
      stdout: { write: (text: string) => deps.stdout.write(text) },
      stderr: { write: (text: string) => deps.stderr.write(text) },
    })
    return toExitCode(code)
  } catch (error: unknown) {
    return reportError(deps, error)
  }
}

/**
 * 取命令名：第一个不以 `-` 开头的参数。
 *
 * 判据：`deploydeck --json status` 里命令在开关之后。只用于分流与服务端命令名，
 * 不承担完整参数解析：带值的开关（`--plan x`）在命令之前出现时这里会读错，
 * 而用法要求命令在前。
 */
function firstPositional(argv: readonly string[]): string {
  return argv.find((argument) => !argument.startsWith('-')) ?? ''
}

/** 只读的 `--help` / `--version`：不需要服务，也不需要单实例锁。 */
function isPassThroughOnly(argv: readonly string[]): boolean {
  return argv.some(
    (argument) => argument === '--help' || argument === '-h' || argument === '--version' || argument === '-v',
  )
}

/** 服务回传的退出码收敛到三值。越界值按业务失败处理，不当成功。 */
function toExitCode(code: number): ExitCode {
  if (code === EXIT_OK) {
    return EXIT_OK
  }
  return code === EXIT_HUMAN_REQUIRED ? EXIT_HUMAN_REQUIRED : EXIT_BUSINESS_FAILURE
}
