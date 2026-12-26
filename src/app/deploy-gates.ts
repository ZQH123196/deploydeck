import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { extname, isAbsolute, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import type { AppDependencies } from '../app/dependencies.js'
import {
  ConfigError,
  EvidenceMissingError,
  HealthCheckFailedError,
} from '../errors.js'
import { isErrnoCode, isInsideOrEqual } from '../util/validate.js'
import {
  DEFAULT_COMMAND_TERM,
  loginShellCommand,
  requireRunningInstance,
  shellQuote,
} from './command.js'

/** 本机 trans_app 健康检查路径。 */
export const LOCAL_HEALTH_PATH = 'health'

/** 本机 trans_app 运行时预设读取路径前缀。 */
export const PRESET_PATH_PREFIX = 'preset'

/** 公网服务探活路径。 */
export const PUBLIC_OPENAPI_PATH = 'openapi.json'

/** TTS 服务公网映射端口。 */
export const TTS_SERVICE_PORT = 6006

/** FA 服务公网映射端口。 */
export const FA_SERVICE_PORT = 6008

/** 本地/公网 HTTP 探活默认超时，毫秒。 */
export const DEFAULT_GATE_PROBE_TIMEOUT_MS = 10_000

/** 派发前远端证据检查超时，秒。 */
export const DISPATCH_EVIDENCE_TIMEOUT_SECONDS = 30

/** 派发前远端证据检查的日志文件。 */
export const DISPATCH_EVIDENCE_LOG_FILE = 'dispatch-evidence.log'

/** 派发前远端证据检查的日志行前缀。 */
export const DISPATCH_EVIDENCE_OUTPUT_PREFIX = 'DEPLOYDECK_GATE'

/** 释放前证据归档门禁的确认标记字段名。 */
export const CONFIRM_RELEASE_WITHOUT_ARCHIVE_FIELD = 'confirmReleaseWithoutArchive'

/** 远端证据检查的证据目录名。 */
export const DISPATCH_EVIDENCE_EVIDENCE_DIRECTORY = 'gates'

/** FA 机上 alignServer 的默认 `.env` 路径。 */
export const DEFAULT_FA_ALIGN_ENV_PATH = '/root/projects/alignServer/.env'

/** FA 机内部只读 HTTP 探测超时，秒。 */
export const FA_CROSS_HOST_PROBE_TIMEOUT_SECONDS = 10

/** FA 机核对与探活远端输出标记前缀。 */
export const FA_GATE_OUTPUT_PREFIX = 'DEPLOYDECK_FA'

/** FA 机核对与探活证据日志文件名。 */
export const FA_DISPATCH_EVIDENCE_LOG_FILE = 'dispatch-evidence-fa.log'

/** 可注入的 HTTP 探活实现。默认使用全局 fetch。 */
export type GateFetch = (
  url: string,
  init: { readonly signal: AbortSignal },
) => Promise<{ readonly status: number }>

async function defaultGateFetch(
  url: string,
  init: { readonly signal: AbortSignal },
): Promise<{ readonly status: number }> {
  const response = await fetch(url, { method: 'GET', redirect: 'manual', signal: init.signal })
  try {
    return { status: response.status }
  } finally {
    await response.body?.cancel().catch(() => undefined)
  }
}

export interface LocalHealthGateOptions {
  readonly baseUrl: string
  readonly preset?: string
  readonly fetchImpl?: GateFetch
  readonly timeoutMs?: number
}

export interface LocalHealthGateResult {
  readonly ok: true
  readonly baseUrl: string
  readonly healthUrl: string
  readonly healthStatus: 200
  readonly preset: string | null
  readonly presetUrl: string | null
  readonly presetStatus: 200 | null
}

export interface PublicServiceAddressInput {
  readonly port: number
  readonly url: string
}

export interface PublicOpenApiGateOptions {
  readonly services: readonly PublicServiceAddressInput[]
  readonly ttsPort?: number
  readonly faPort?: number
  readonly fetchImpl?: GateFetch
  readonly timeoutMs?: number
}

export interface PublicOpenApiCheck {
  readonly role: 'tts' | 'fa'
  readonly port: number
  readonly sourceUrl: string
  readonly probeUrl: string
  readonly status: 200
}

export interface PublicOpenApiGateResult {
  readonly ok: true
  readonly ttsPort: number
  readonly faPort: number
  readonly checks: readonly PublicOpenApiCheck[]
}

export interface DispatchEvidenceGateOptions {
  readonly instanceId: string
  readonly samplerJsonlPaths: readonly string[]
  readonly sglangLogPaths: readonly string[]
  readonly faInstanceId?: string
  readonly ttsPublicOrigin?: string
  readonly faAlignEnvPath?: string
  readonly requireAllowPrivateIps?: boolean
}

export interface DispatchEvidenceCheck {
  readonly kind: 'sampler' | 'sglang'
  readonly path: string
  readonly bytes: number
}

export interface DispatchEvidenceFaCheck {
  readonly instanceId: string
  readonly ttsPublicOrigin: string
  readonly alignEnvPath: string
  readonly allowedOriginsMatched: true
  readonly allowPrivateIpsRequired: boolean
  readonly allowPrivateIps: boolean | null
  readonly probeUrl: string
  readonly probeStatus: 200
}

export interface DispatchEvidenceGateResult {
  readonly ok: true
  readonly instanceId: string
  readonly checks: readonly DispatchEvidenceCheck[]
  readonly faCheck?: DispatchEvidenceFaCheck
}

export interface ReleaseArchivePaths {
  readonly sglangDecodeLogPaths: readonly string[]
  readonly samplerJsonlPaths: readonly string[]
}

export interface ReleaseArchiveGateOptions {
  readonly evidenceDir?: string
  readonly archive?: ReleaseArchivePaths
  readonly confirmReleaseWithoutArchive?: boolean
}

export interface ReleaseArchiveGateResult {
  readonly mode: 'archived' | 'confirmed-without-archive'
  readonly evidenceDir: string | null
  readonly sglangDecodeLogPaths: readonly string[]
  readonly samplerJsonlPaths: readonly string[]
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function assertHttpBaseUrl(raw: string, label: string): URL {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new ConfigError(`${label} 不是合法 URL：${raw}。`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ConfigError(`${label} 必须是 http 或 https 地址，当前协议：${parsed.protocol}。`)
  }
  return parsed
}

const LOCAL_HEALTH_ALLOWED_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * 本机 trans_app 地址校验：只允许本机回环地址，且不允许 URL userinfo。
 * 零云费前置门禁不能把请求发到非本机地址，也不能带凭据片段。
 */
function assertLocalHealthBaseUrl(raw: string, label: string): URL {
  const parsed = assertHttpBaseUrl(raw, label)
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new ConfigError(`${label} 不能包含 URL userinfo（用户名或密码）：${raw}。`)
  }
  if (!LOCAL_HEALTH_ALLOWED_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    throw new ConfigError(
      `${label} 必须是本机回环地址（127.0.0.1、localhost 或 ::1），当前主机：${parsed.hostname}。`,
    )
  }
  return parsed
}

function assertPresetName(raw: string): string {
  if (raw.trim().length === 0) {
    throw new ConfigError('preset 不能为空串。')
  }
  if (raw === '.' || raw === '..') {
    throw new ConfigError(`preset 不能是 "." 或 ".."：${raw}。`)
  }
  if (raw.includes('/') || raw.includes('\\')) {
    throw new ConfigError(`preset 不能包含路径分隔符（/ 或 \\）：${raw}。`)
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ConfigError(`preset 不能包含控制字符：${JSON.stringify(raw)}。`)
  }
  return raw
}

function buildChildUrl(base: URL, childPath: string): string {
  const normalized = new URL(base.toString())
  if (!normalized.pathname.endsWith('/')) {
    normalized.pathname = `${normalized.pathname}/`
  }
  return new URL(childPath, normalized).toString()
}

function resolveProbeTimeout(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined) {
    return DEFAULT_GATE_PROBE_TIMEOUT_MS
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new ConfigError(`timeoutMs 必须是正整数，当前值：${String(timeoutMs)}。`)
  }
  return timeoutMs
}

async function fetchStatus(
  url: string,
  fetchImpl: GateFetch,
  timeoutMs: number,
): Promise<number> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref()
  try {
    const response = await fetchImpl(url, { signal: controller.signal })
    return response.status
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 零云费前置门禁：开 GPU 前校验本机 trans_app `/health` 返回 HTTP 200，
 * 可选校验指定运行时 preset 可读（GET /preset/<name> 返回 200）。
 *
 * 非 200 或请求失败直接抛 `HealthCheckFailedError`，不降级、不重试、不静默放行。
 */
export async function assertLocalTransAppHealthy(
  options: LocalHealthGateOptions,
): Promise<LocalHealthGateResult> {
  const base = assertLocalHealthBaseUrl(options.baseUrl, 'baseUrl')
  const timeoutMs = resolveProbeTimeout(options.timeoutMs)
  const fetchImpl = options.fetchImpl ?? defaultGateFetch
  const preset = options.preset === undefined ? null : assertPresetName(options.preset)
  const healthUrl = buildChildUrl(base, LOCAL_HEALTH_PATH)
  let healthStatus: number
  try {
    healthStatus = await fetchStatus(healthUrl, fetchImpl, timeoutMs)
  } catch (error: unknown) {
    throw new HealthCheckFailedError(
      `零云费前置门禁未通过：本机 trans_app GET ${healthUrl} 请求失败（${errorMessageOf(error)}），` +
        '期望 HTTP 200。未开 GPU；请先启动本机 trans_app 后重试。',
    )
  }
  if (healthStatus !== 200) {
    throw new HealthCheckFailedError(
      `零云费前置门禁未通过：本机 trans_app GET ${healthUrl} 返回 HTTP ${String(healthStatus)}，` +
        '期望 HTTP 200。未开 GPU；请修复本机 trans_app 后重试。',
    )
  }
  if (preset === null) {
    return {
      ok: true,
      baseUrl: base.toString(),
      healthUrl,
      healthStatus: 200,
      preset: null,
      presetUrl: null,
      presetStatus: null,
    }
  }
  const presetUrl = buildChildUrl(base, `${PRESET_PATH_PREFIX}/${encodeURIComponent(preset)}`)
  let presetStatus: number
  try {
    presetStatus = await fetchStatus(presetUrl, fetchImpl, timeoutMs)
  } catch (error: unknown) {
    throw new HealthCheckFailedError(
      `零云费前置门禁未通过：本机 trans_app GET ${presetUrl} 请求失败（${errorMessageOf(error)}），` +
        `预设「${preset}」不可读。未开 GPU；请确认本轮 preset 已写入本机 trans_app 后重试。`,
    )
  }
  if (presetStatus !== 200) {
    throw new HealthCheckFailedError(
      `零云费前置门禁未通过：本机 trans_app GET ${presetUrl} 返回 HTTP ${String(presetStatus)}，` +
        `预设「${preset}」不可读（期望 HTTP 200）。未开 GPU；请确认本轮 preset 名称正确且服务已加载后重试。`,
    )
  }
  return {
    ok: true,
    baseUrl: base.toString(),
    healthUrl,
    healthStatus: 200,
    preset,
    presetUrl,
    presetStatus: 200,
  }
}

function assertPortNumber(port: number, label: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError(`${label} 必须是 1-65535 的整数端口，当前值：${String(port)}。`)
  }
  return port
}

function normalizeServiceAddresses(
  services: readonly PublicServiceAddressInput[],
): Array<{ readonly port: number; readonly url: string }> {
  if (!Array.isArray(services) || services.length === 0) {
    throw new ConfigError('services 不能为空：请传入 GET /v1/instances/:id/addresses 的实时结果。')
  }
  return services.map((service, index) => {
    const port = assertPortNumber(service.port, `services[${String(index)}].port`)
    const url = assertHttpBaseUrl(service.url, `services[${String(index)}].url`).toString()
    return { port, url }
  })
}

function requireServiceAddress(
  services: readonly { readonly port: number; readonly url: string }[],
  port: number,
  roleLabel: string,
): { readonly port: number; readonly url: string } {
  const matches = services.filter((service) => service.port === port)
  const first = matches[0]
  if (first === undefined) {
    throw new HealthCheckFailedError(
      `公网双 200 门禁未通过：实时 addresses 缺少 ${roleLabel} 端口 ${String(port)} 的地址。` +
        '未派发；请先 GET /v1/instances/:instanceId/addresses 重读实时地址后重试。',
    )
  }
  if (matches.length > 1) {
    throw new ConfigError(
      `services 里端口 ${String(port)} 出现 ${String(matches.length)} 次，无法确定 ${roleLabel} 地址。`,
    )
  }
  return first
}

/**
 * 公网双 200 探活门禁：逐一从本机探测实时 addresses 里 TTS 6006 与 FA 6008
 * 的 `/openapi.json`，两次都返回 HTTP 200 才放行。
 *
 * 任一地址非 200 或请求失败直接抛 `HealthCheckFailedError`，不派发、不降级。
 */
export async function assertPublicOpenApiDual200(
  options: PublicOpenApiGateOptions,
): Promise<PublicOpenApiGateResult> {
  const ttsPort = assertPortNumber(options.ttsPort ?? TTS_SERVICE_PORT, 'ttsPort')
  const faPort = assertPortNumber(options.faPort ?? FA_SERVICE_PORT, 'faPort')
  if (ttsPort === faPort) {
    throw new ConfigError(`ttsPort 与 faPort 不能相同，当前都是 ${String(ttsPort)}。`)
  }
  const services = normalizeServiceAddresses(options.services)
  const timeoutMs = resolveProbeTimeout(options.timeoutMs)
  const fetchImpl = options.fetchImpl ?? defaultGateFetch
  const targets = [
    { role: 'tts' as const, label: 'TTS', target: requireServiceAddress(services, ttsPort, 'TTS') },
    { role: 'fa' as const, label: 'FA', target: requireServiceAddress(services, faPort, 'FA') },
  ]
  const checks: PublicOpenApiCheck[] = []
  const failures: string[] = []
  for (const entry of targets) {
    const probeUrl = buildChildUrl(
      assertHttpBaseUrl(entry.target.url, `${entry.label} 地址`),
      PUBLIC_OPENAPI_PATH,
    )
    try {
      const status = await fetchStatus(probeUrl, fetchImpl, timeoutMs)
      if (status !== 200) {
        failures.push(
          `${entry.label}（端口 ${String(entry.target.port)}）GET ${probeUrl} 返回 HTTP ${String(status)}`,
        )
        continue
      }
      checks.push({
        role: entry.role,
        port: entry.target.port,
        sourceUrl: entry.target.url,
        probeUrl,
        status: 200,
      })
    } catch (error: unknown) {
      failures.push(
        `${entry.label}（端口 ${String(entry.target.port)}）GET ${probeUrl} 请求失败（${errorMessageOf(error)}）`,
      )
    }
  }
  if (failures.length > 0) {
    throw new HealthCheckFailedError(
      `公网双 200 门禁未通过：${failures.join('；')}。` +
        '未派发；请先排除公网网关或服务异常后重试。',
    )
  }
  return { ok: true, ttsPort, faPort, checks }
}

function assertRemoteAbsolutePath(raw: string, label: string): string {
  if (raw.trim().length === 0) {
    throw new ConfigError(`${label} 不能为空。`)
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ConfigError(`${label} 不能包含控制字符：${JSON.stringify(raw)}。`)
  }
  if (!raw.startsWith('/')) {
    throw new ConfigError(`${label} 必须是实例上的绝对路径：${raw}。`)
  }
  return raw
}

function parseTtsPublicOriginPort(portText: string): number {
  if (!/^[0-9]+$/.test(portText)) {
    throw new ConfigError('ttsPublicOrigin 端口非法（必须是 1-65535 的整数）。')
  }
  const port = Number(portText)
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new ConfigError('ttsPublicOrigin 端口非法（必须是 1-65535 的整数）。')
  }
  return port
}

/**
 * 校验并归一化 TTS 公网 origin。
 *
 * 口径与 alignServer `audio_url.py` 的 `_parse_origin_entry` / `_format_origin` 一致：
 * 只接受 `scheme://host[:port]`；scheme/host 小写；默认端口省略；
 * 路径只允许空或单个 `/`；拒绝 userinfo、路径、查询串、片段、控制字符与非法端口。
 */
export function normalizeTtsPublicOrigin(raw: string): string {
  if (typeof raw !== 'string') {
    throw new ConfigError('ttsPublicOrigin 必须是字符串。')
  }
  if (/[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ConfigError('ttsPublicOrigin 不能包含控制字符。')
  }
  const trimmed = raw.trim()
  if (trimmed.length === 0) {
    throw new ConfigError('ttsPublicOrigin 不能为空。')
  }
  if (/\s/.test(trimmed)) {
    throw new ConfigError('ttsPublicOrigin 不能包含空白字符。')
  }
  if (trimmed.includes('\\')) {
    throw new ConfigError('ttsPublicOrigin 不能包含反斜杠。')
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new ConfigError('ttsPublicOrigin 只能写 scheme://host[:port]，不能带查询串或片段。')
  }
  const match = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/(.*)$/.exec(trimmed)
  if (match === null) {
    throw new ConfigError('ttsPublicOrigin 只能写 scheme://host[:port]。')
  }
  const scheme = match[1]!.toLowerCase()
  if (scheme !== 'http' && scheme !== 'https') {
    throw new ConfigError('ttsPublicOrigin 的 scheme 必须是 http 或 https。')
  }
  const rest = match[2]!
  if (rest.length === 0) {
    throw new ConfigError('ttsPublicOrigin 缺少主机名。')
  }
  const slashIndex = rest.indexOf('/')
  const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest
  const path = slashIndex >= 0 ? rest.slice(slashIndex) : ''
  if (path !== '' && path !== '/') {
    throw new ConfigError('ttsPublicOrigin 只能写 scheme://host[:port]，不能带路径、查询串或片段。')
  }
  if (authority.length === 0) {
    throw new ConfigError('ttsPublicOrigin 缺少主机名。')
  }
  if (authority.includes('@')) {
    throw new ConfigError('ttsPublicOrigin 不能包含 URL userinfo（用户名或密码）。')
  }
  const defaultPort = scheme === 'https' ? 443 : 80
  let hostname: string
  let port = defaultPort
  if (authority.startsWith('[')) {
    const closing = authority.indexOf(']')
    if (
      closing <= 1 ||
      authority.indexOf('[', 1) >= 0 ||
      authority.indexOf(']', closing + 1) >= 0
    ) {
      throw new ConfigError('ttsPublicOrigin 主机名非法。')
    }
    const inner = authority.slice(1, closing)
    if (!/^[0-9A-Fa-f:.%]+$/.test(inner)) {
      throw new ConfigError('ttsPublicOrigin 主机名非法。')
    }
    hostname = `[${inner.toLowerCase()}]`
    const tail = authority.slice(closing + 1)
    if (tail.length > 0) {
      if (!tail.startsWith(':')) {
        throw new ConfigError('ttsPublicOrigin 端口非法（必须是 1-65535 的整数）。')
      }
      port = parseTtsPublicOriginPort(tail.slice(1))
    }
  } else {
    if (authority.includes('[') || authority.includes(']')) {
      throw new ConfigError('ttsPublicOrigin 主机名非法。')
    }
    const colonIndex = authority.indexOf(':')
    let rawHost: string
    if (colonIndex >= 0) {
      rawHost = authority.slice(0, colonIndex)
      const portText = authority.slice(colonIndex + 1)
      if (portText.includes(':')) {
        throw new ConfigError('ttsPublicOrigin 端口非法（必须是 1-65535 的整数）。')
      }
      port = parseTtsPublicOriginPort(portText)
    } else {
      rawHost = authority
    }
    if (rawHost.length === 0) {
      throw new ConfigError('ttsPublicOrigin 缺少主机名。')
    }
    if (!/^[A-Za-z0-9._-]+$/.test(rawHost)) {
      throw new ConfigError('ttsPublicOrigin 主机名包含非法字符。')
    }
    hostname = rawHost.toLowerCase()
  }
  // 用 W3C URL 解析复核 IPv6 / 端口语法；规范化仍按 alignServer 口径保留原始 host。
  try {
    const validated = new URL(`${scheme}://${authority}`)
    const validatedPort = validated.port === '' ? defaultPort : Number(validated.port)
    if (validatedPort !== port) {
      throw new Error('port mismatch')
    }
  } catch {
    throw new ConfigError('ttsPublicOrigin 不是合法 origin。')
  }
  return port === defaultPort
    ? `${scheme}://${hostname}`
    : `${scheme}://${hostname}:${String(port)}`
}

export function buildDispatchEvidenceCheckCommand(
  samplerJsonlPaths: readonly string[],
  sglangLogPaths: readonly string[],
): string {
  const calls = [
    ...samplerJsonlPaths.map((path) => `check_evidence_path sampler ${shellQuote(path)}`),
    ...sglangLogPaths.map((path) => `check_evidence_path sglang ${shellQuote(path)}`),
  ]
  return [
    'check_evidence_path() {',
    '  kind="$1"',
    '  p="$2"',
    '  if [ ! -e "$p" ]; then',
    `    printf '${DISPATCH_EVIDENCE_OUTPUT_PREFIX}\\t%s\\t%s\\tmissing\\t0\\n' "$kind" "$p"`,
    '    return 0',
    '  fi',
    '  if [ ! -f "$p" ]; then',
    `    printf '${DISPATCH_EVIDENCE_OUTPUT_PREFIX}\\t%s\\t%s\\tnot-regular\\t0\\n' "$kind" "$p"`,
    '    return 0',
    '  fi',
    '  if [ ! -r "$p" ]; then',
    `    printf '${DISPATCH_EVIDENCE_OUTPUT_PREFIX}\\t%s\\t%s\\tunreadable\\t0\\n' "$kind" "$p"`,
    '    return 0',
    '  fi',
    '  size=$(wc -c < "$p" 2>/dev/null | tr -d " ")',
    '  if [ -z "$size" ]; then',
    '    size=0',
    '  fi',
    '  if [ "$size" -le 0 ]; then',
    `    printf '${DISPATCH_EVIDENCE_OUTPUT_PREFIX}\\t%s\\t%s\\tempty\\t%s\\n' "$kind" "$p" "$size"`,
    '    return 0',
    '  fi',
    `  printf '${DISPATCH_EVIDENCE_OUTPUT_PREFIX}\\t%s\\t%s\\tok\\t%s\\n' "$kind" "$p" "$size"`,
    '  return 0',
    '}',
    ...calls,
  ].join('\n')
}

interface RemoteEvidenceLine {
  readonly kind: 'sampler' | 'sglang'
  readonly path: string
  readonly status: string
  readonly bytes: number
}

function evidenceLineKey(kind: 'sampler' | 'sglang', path: string): string {
  return `${kind}\n${path}`
}

export function parseDispatchEvidenceCheckOutput(
  stdout: string,
): Map<string, RemoteEvidenceLine> {
  const parsed = new Map<string, RemoteEvidenceLine>()
  for (const line of stdout.split('\n')) {
    if (!line.startsWith(`${DISPATCH_EVIDENCE_OUTPUT_PREFIX}\t`)) {
      continue
    }
    const parts = line.split('\t')
    const kind = parts[1]
    const path = parts[2]
    const status = parts[3]
    const rawBytes = parts[4]
    if (
      (kind !== 'sampler' && kind !== 'sglang') ||
      path === undefined ||
      path.length === 0 ||
      status === undefined ||
      rawBytes === undefined
    ) {
      continue
    }
    const bytes = Number(rawBytes)
    parsed.set(evidenceLineKey(kind, path), {
      kind,
      path,
      status,
      bytes: Number.isFinite(bytes) ? bytes : 0,
    })
  }
  return parsed
}

function remoteStatusLabel(status: string): string {
  switch (status) {
    case 'ok':
      return '可读且非空'
    case 'missing':
      return '文件不存在'
    case 'not-regular':
      return '不是普通文件'
    case 'unreadable':
      return '不可读'
    case 'empty':
      return '文件为空（尚未落盘）'
    default:
      return `状态异常（${status}）`
  }
}

/**
 * 远端 `.env` 解析器（awk）。
 *
 * 只在远端读取并解析 `.env`，输出脱敏后的状态标记，不回显任何 `.env` 原文或密钥。
 * 解析口径参考 python-dotenv：支持注释、空行、`export ` 前缀、空白、单引号/双引号
 * （含多行与转义）、CRLF 与 BOM；同名键以后出现的为准。只关心
 * `AUDIO_URL_ALLOWED_ORIGINS` 与 `AUDIO_URL_ALLOW_PRIVATE_IPS` 两个键。
 */
const FA_ENV_AWK_PROGRAM = String.raw`
BEGIN {
  content = ""
  first_line = 1
  while ((getline line) > 0) {
    if (first_line) {
      sub(/^\357\273\277/, "", line)
      first_line = 0
    }
    sub(/\r$/, "", line)
    content = content line "\n"
  }
  parse_env(content)
  if (!allowed_seen) {
    ao_status = "missing"
  } else {
    v = trim(allowed_value)
    if (v == "") ao_status = "empty"
    else ao_status = check_origins(v, expected)
  }
  if (!private_seen) {
    ip_status = "missing"
  } else {
    v = tolower(trim(private_value))
    if (v == "") ip_status = "empty"
    else if (v == "1" || v == "true" || v == "yes" || v == "on") ip_status = "true"
    else if (v == "0" || v == "false" || v == "no" || v == "off") ip_status = "false"
    else ip_status = "invalid"
  }
  printf "${FA_GATE_OUTPUT_PREFIX}\tallowed_origins\t%s\n", ao_status
  printf "${FA_GATE_OUTPUT_PREFIX}\tallow_private_ips\t%s\n", ip_status
  if (ao_status == "match" && (require != "true" || ip_status == "true")) {
    exit 0
  }
  exit 2
}
function trim(s) {
  sub(/^[ \t\r\n]+/, "", s)
  sub(/[ \t\r\n]+$/, "", s)
  return s
}
function strip_comment(v,    n, i, c, prev) {
  n = length(v)
  for (i = 1; i <= n; i++) {
    c = substr(v, i, 1)
    if (c == "#") {
      if (i == 1) continue
      prev = substr(v, i - 1, 1)
      if (prev == " " || prev == "\t") return substr(v, 1, i - 1)
    }
  }
  return v
}
function parse_env(s,    n, i, c, d, key, value, had_eq_ws, line_bad) {
  n = length(s)
  i = 1
  while (i <= n) {
    while (i <= n) {
      c = substr(s, i, 1)
      if (c == " " || c == "\t" || c == "\n" || c == "\r") i++
      else break
    }
    if (i > n) break
    c = substr(s, i, 1)
    if (c == "#") {
      while (i <= n && substr(s, i, 1) != "\n") i++
      i++
      continue
    }
    if (substr(s, i, 6) == "export" && i + 6 <= n) {
      d = substr(s, i + 6, 1)
      if (d == " " || d == "\t") {
        i += 6
        while (i <= n && (substr(s, i, 1) == " " || substr(s, i, 1) == "\t")) i++
      }
    }
    key = ""
    if (substr(s, i, 1) == "\047") {
      i++
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "\047") { i++; break }
        key = key c
        i++
      }
    } else {
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "=" || c == "#" || c == " " || c == "\t" || c == "\n" || c == "\r") break
        key = key c
        i++
      }
    }
    while (i <= n && (substr(s, i, 1) == " " || substr(s, i, 1) == "\t")) i++
    if (key == "" || substr(s, i, 1) != "=") {
      while (i <= n && substr(s, i, 1) != "\n") i++
      i++
      continue
    }
    i++
    had_eq_ws = 0
    while (i <= n && (substr(s, i, 1) == " " || substr(s, i, 1) == "\t")) {
      had_eq_ws = 1
      i++
    }
    value = ""
    line_bad = 0
    c = substr(s, i, 1)
    if (had_eq_ws == 1 && c == "#") {
      while (i <= n && substr(s, i, 1) != "\n") i++
      i++
      value = ""
    } else if (c == "" || c == "\n" || c == "\r") {
      value = ""
      if (i <= n) i++
    } else if (c == "\047") {
      i++
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "\\" && i < n) {
          d = substr(s, i + 1, 1)
          if (d == "\\" || d == "\047") { value = value d; i += 2 }
          else { value = value "\\" d; i += 2 }
          continue
        }
        if (c == "\047") { i++; break }
        value = value c
        i++
      }
      while (i <= n && (substr(s, i, 1) == " " || substr(s, i, 1) == "\t")) i++
      c = substr(s, i, 1)
      if (c == "#") {
        while (i <= n && substr(s, i, 1) != "\n") i++
      } else if (c != "\n" && c != "\r" && i <= n) {
        line_bad = 1
        while (i <= n && substr(s, i, 1) != "\n") i++
      }
      if (i <= n && substr(s, i, 1) == "\n") i++
    } else if (c == "\"") {
      i++
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "\\" && i < n) {
          d = substr(s, i + 1, 1)
          if (d == "n") { value = value "\n"; i += 2 }
          else if (d == "r") { value = value "\r"; i += 2 }
          else if (d == "t") { value = value "\t"; i += 2 }
          else if (d == "a") { value = value "\007"; i += 2 }
          else if (d == "b") { value = value "\010"; i += 2 }
          else if (d == "f") { value = value "\014"; i += 2 }
          else if (d == "v") { value = value "\013"; i += 2 }
          else if (d == "\\" || d == "\"" || d == "\047") { value = value d; i += 2 }
          else { value = value "\\" d; i += 2 }
          continue
        }
        if (c == "\"") { i++; break }
        value = value c
        i++
      }
      while (i <= n && (substr(s, i, 1) == " " || substr(s, i, 1) == "\t")) i++
      c = substr(s, i, 1)
      if (c == "#") {
        while (i <= n && substr(s, i, 1) != "\n") i++
      } else if (c != "\n" && c != "\r" && i <= n) {
        line_bad = 1
        while (i <= n && substr(s, i, 1) != "\n") i++
      }
      if (i <= n && substr(s, i, 1) == "\n") i++
    } else {
      while (i <= n) {
        c = substr(s, i, 1)
        if (c == "\n" || c == "\r") break
        value = value c
        i++
      }
      if (i <= n) i++
      value = trim(strip_comment(value))
    }
    if (line_bad == 0) {
      if (key == "AUDIO_URL_ALLOWED_ORIGINS") { allowed_seen = 1; allowed_value = value }
      else if (key == "AUDIO_URL_ALLOW_PRIVATE_IPS") { private_seen = 1; private_value = value }
    }
  }
}
function check_origins(raw, wanted,    entries, count, i, e, any, invalid, matched, norm) {
  count = split(raw, entries, ",")
  any = 0
  invalid = 0
  matched = 0
  for (i = 1; i <= count; i++) {
    e = trim(entries[i])
    if (e == "") continue
    any = 1
    norm = normalize_origin(e)
    if (norm == "") { invalid = 1; continue }
    if (norm == wanted) matched = 1
  }
  if (!any) return "empty"
  if (invalid) return "invalid"
  if (matched) return "match"
  return "mismatch"
}
function normalize_origin(raw,    s, idx, scheme, rest, slash, path, authority, host, portstr, tail, rb, colon, port, defport, display, had_port) {
  s = trim(raw)
  if (s == "") return ""
  if (s ~ /[ \t\r\n]/) return ""
  idx = index(s, "://")
  if (idx <= 1) return ""
  scheme = tolower(substr(s, 1, idx - 1))
  if (scheme != "http" && scheme != "https") return ""
  rest = substr(s, idx + 3)
  if (rest == "") return ""
  if (index(rest, "?") > 0 || index(rest, "#") > 0 || index(rest, "\\") > 0) return ""
  slash = index(rest, "/")
  if (slash > 0) {
    path = substr(rest, slash)
    if (path != "/") return ""
    authority = substr(rest, 1, slash - 1)
  } else {
    authority = rest
  }
  if (authority == "") return ""
  if (index(authority, "@") > 0) return ""
  if (scheme == "http") defport = 80; else defport = 443
  had_port = 0
  if (substr(authority, 1, 1) == "[") {
    rb = index(authority, "]")
    if (rb <= 2) return ""
    host = tolower(substr(authority, 2, rb - 2))
    tail = substr(authority, rb + 1)
    if (tail == "") {
      portstr = ""
    } else if (substr(tail, 1, 1) == ":") {
      had_port = 1
      portstr = substr(tail, 2)
    } else {
      return ""
    }
    display = "[" host "]"
  } else {
    if (index(authority, "[") > 0 || index(authority, "]") > 0) return ""
    colon = index(authority, ":")
    if (colon > 0) {
      if (index(substr(authority, colon + 1), ":") > 0) return ""
      had_port = 1
      host = tolower(substr(authority, 1, colon - 1))
      portstr = substr(authority, colon + 1)
    } else {
      host = tolower(authority)
      portstr = ""
    }
    if (host == "") return ""
    display = host
  }
  if (host == "" || host ~ /[ \t\r\n]/) return ""
  if (had_port == 1) {
    if (portstr !~ /^[0-9]+$/) return ""
    port = portstr + 0
    if (port < 1 || port > 65535) return ""
  } else {
    port = defport
  }
  if (port == defport) return scheme "://" display
  return scheme "://" display ":" port
}
`

export interface FaCrossHostCheckCommandOptions {
  readonly alignEnvPath: string
  readonly expectedTtsOrigin: string
  readonly requireAllowPrivateIps: boolean
  readonly probeUrl: string
  readonly probeTimeoutSeconds?: number
}

export interface FaCrossHostProbeResult {
  readonly httpStatus: string
  readonly curlExit: string
}

export interface FaCrossHostCheckOutput {
  readonly fileStatus: string | null
  readonly fileBytes: number | null
  readonly allowedOriginsStatus: string | null
  readonly allowPrivateIpsStatus: string | null
  readonly probe: FaCrossHostProbeResult | null
}

/**
 * FA 机内部核对与探活命令：只读 `.env` 与只读 HTTP GET，输出脱敏状态标记。
 *
 * `.env` 只在远端 awk 中解析并比较，命令与证据日志都不回显 `.env` 原文或密钥。
 * HTTP 探测用 curl 且带 `-q --max-redirs 0`、不带 `-L`：不读 `~/.curlrc`、不跟随重定向；
 * 超时由 curl `--max-time` 限制。
 * 所有外部输入都经 `shellQuote` 引用，避免命令注入。
 */
export function buildFaCrossHostCheckCommand(options: FaCrossHostCheckCommandOptions): string {
  const probeTimeoutSeconds =
    options.probeTimeoutSeconds ?? FA_CROSS_HOST_PROBE_TIMEOUT_SECONDS
  if (!Number.isInteger(probeTimeoutSeconds) || probeTimeoutSeconds <= 0) {
    throw new ConfigError(
      `probeTimeoutSeconds 必须是正整数，当前值：${String(probeTimeoutSeconds)}。`,
    )
  }
  const prefix = FA_GATE_OUTPUT_PREFIX
  return [
    `env_path=${shellQuote(options.alignEnvPath)}`,
    `expected_origin=${shellQuote(options.expectedTtsOrigin)}`,
    `require_private=${shellQuote(options.requireAllowPrivateIps ? 'true' : 'false')}`,
    `probe_url=${shellQuote(options.probeUrl)}`,
    `probe_timeout=${String(probeTimeoutSeconds)}`,
    'if [ ! -e "$env_path" ]; then',
    `  printf '${prefix}\\tfile\\tmissing\\t0\\n'`,
    '  exit 0',
    'fi',
    'if [ ! -f "$env_path" ]; then',
    `  printf '${prefix}\\tfile\\tnot-regular\\t0\\n'`,
    '  exit 0',
    'fi',
    'if [ ! -r "$env_path" ]; then',
    `  printf '${prefix}\\tfile\\tunreadable\\t0\\n'`,
    '  exit 0',
    'fi',
    'size=$(wc -c < "$env_path" 2>/dev/null | tr -d " ")',
    'case "$size" in ""|*[!0-9]*) size=0 ;; esac',
    'if [ "$size" -le 0 ]; then',
    `  printf '${prefix}\\tfile\\tempty\\t0\\n'`,
    '  exit 0',
    'fi',
    `printf '${prefix}\\tfile\\tok\\t%s\\n' "$size"`,
    `awk -v expected="$expected_origin" -v require="$require_private" ${shellQuote(FA_ENV_AWK_PROGRAM)} < "$env_path"`,
    'env_status=$?',
    'if [ "$env_status" -eq 0 ]; then',
    `  http_code=$(curl -q --max-redirs 0 -sS -o /dev/null -w '%{http_code}' --max-time "$probe_timeout" "$probe_url" 2>/dev/null)`,
    '  curl_status=$?',
    '  if [ -z "$http_code" ]; then http_code=000; fi',
    `  printf '${prefix}\\tprobe\\t%s\\t%s\\n' "$http_code" "$curl_status"`,
    'else',
    `  printf '${prefix}\\tprobe\\tskipped\\t0\\n'`,
    'fi',
    'exit 0',
  ].join('\n')
}

export function parseFaCrossHostCheckOutput(stdout: string): FaCrossHostCheckOutput {
  let fileStatus: string | null = null
  let fileBytes: number | null = null
  let allowedOriginsStatus: string | null = null
  let allowPrivateIpsStatus: string | null = null
  let probe: FaCrossHostProbeResult | null = null
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (!line.startsWith(`${FA_GATE_OUTPUT_PREFIX}\t`)) {
      continue
    }
    const parts = line.split('\t')
    if (parts[1] === 'file' && parts[2] !== undefined) {
      fileStatus = parts[2]
      const bytes = Number(parts[3])
      fileBytes = Number.isFinite(bytes) ? bytes : null
    } else if (parts[1] === 'allowed_origins' && parts[2] !== undefined) {
      allowedOriginsStatus = parts[2]
    } else if (parts[1] === 'allow_private_ips' && parts[2] !== undefined) {
      allowPrivateIpsStatus = parts[2]
    } else if (
      parts[1] === 'probe' &&
      parts[2] !== undefined &&
      parts[3] !== undefined
    ) {
      probe = { httpStatus: parts[2], curlExit: parts[3] }
    }
  }
  return {
    fileStatus,
    fileBytes,
    allowedOriginsStatus,
    allowPrivateIpsStatus,
    probe,
  }
}

interface ResolvedFaCrossHostGateOptions {
  readonly instanceId: string
  readonly ttsPublicOrigin: string
  readonly alignEnvPath: string
  readonly requireAllowPrivateIps: boolean
}

function resolveFaCrossHostGateOptions(
  options: DispatchEvidenceGateOptions,
): ResolvedFaCrossHostGateOptions | null {
  const faRequested =
    options.faInstanceId !== undefined ||
    options.ttsPublicOrigin !== undefined ||
    options.faAlignEnvPath !== undefined ||
    options.requireAllowPrivateIps !== undefined
  if (!faRequested) {
    return null
  }
  const missing: string[] = []
  if (options.faInstanceId === undefined) missing.push('faInstanceId')
  if (options.ttsPublicOrigin === undefined) missing.push('ttsPublicOrigin')
  if (missing.length > 0) {
    throw new ConfigError(
      'FA→TTS 跨机门禁参数不完整：传入 faInstanceId/ttsPublicOrigin/faAlignEnvPath/requireAllowPrivateIps ' +
        `中任意字段时，必须同时给出 ${missing.join(' 与 ')}。`,
    )
  }
  const rawFaInstanceId = options.faInstanceId!
  const rawTtsOrigin = options.ttsPublicOrigin!
  if (rawFaInstanceId.trim().length === 0) {
    throw new ConfigError('faInstanceId 不能为空。')
  }
  if (/[\u0000-\u001f\u007f]/.test(rawFaInstanceId)) {
    throw new ConfigError(
      `faInstanceId 不能包含控制字符：${JSON.stringify(rawFaInstanceId)}。`,
    )
  }
  if (
    options.requireAllowPrivateIps !== undefined &&
    typeof options.requireAllowPrivateIps !== 'boolean'
  ) {
    throw new ConfigError(
      `requireAllowPrivateIps 必须是布尔值，当前值：${String(options.requireAllowPrivateIps)}。`,
    )
  }
  const ttsPublicOrigin = normalizeTtsPublicOrigin(rawTtsOrigin)
  const alignEnvPath = assertRemoteAbsolutePath(
    options.faAlignEnvPath ?? DEFAULT_FA_ALIGN_ENV_PATH,
    'faAlignEnvPath',
  )
  return {
    instanceId: rawFaInstanceId,
    ttsPublicOrigin,
    alignEnvPath,
    requireAllowPrivateIps: options.requireAllowPrivateIps === true,
  }
}

function describeAllowedOriginsFailure(status: string | null): string {
  switch (status) {
    case 'missing':
      return '缺失 AUDIO_URL_ALLOWED_ORIGINS'
    case 'empty':
      return 'AUDIO_URL_ALLOWED_ORIGINS 为空'
    case 'mismatch':
      return 'AUDIO_URL_ALLOWED_ORIGINS 不匹配（未精确包含）'
    case 'invalid':
      return 'AUDIO_URL_ALLOWED_ORIGINS 含非法条目，无法精确匹配'
    case null:
      return '未返回 AUDIO_URL_ALLOWED_ORIGINS 核对结果'
    default:
      return `未能核对 AUDIO_URL_ALLOWED_ORIGINS（状态：${status}）`
  }
}

function describeAllowPrivateIpsFailure(status: string): string {
  switch (status) {
    case 'missing':
      return '缺失'
    case 'empty':
      return '为空'
    case 'false':
      return '当前为 false'
    case 'invalid':
      return '不是合法布尔值'
    default:
      return `状态未知（${status}）`
  }
}

function describeCurlExit(exitCode: string): string {
  switch (exitCode) {
    case '6':
      return 'DNS 解析失败（curl 退出码 6）'
    case '7':
      return '连接失败（curl 退出码 7）'
    case '28':
      return '请求超时（curl 退出码 28）'
    case '52':
      return '服务端无响应（curl 退出码 52）'
    case '56':
      return '接收响应失败（curl 退出码 56）'
    case '127':
      return 'FA 实例缺少 curl 命令（curl 退出码 127）'
    default:
      return `curl 非零退出（curl 退出码 ${exitCode}）`
  }
}

async function assertFaCrossHostGate(
  deps: AppDependencies,
  fa: ResolvedFaCrossHostGateOptions,
): Promise<DispatchEvidenceFaCheck> {
  const logDir = await deps.commandEvidenceDir(DISPATCH_EVIDENCE_EVIDENCE_DIRECTORY, fa.instanceId)
  const logPath = join(logDir, FA_DISPATCH_EVIDENCE_LOG_FILE)
  const probeUrl = `${fa.ttsPublicOrigin}/${PUBLIC_OPENAPI_PATH}`
  const session = await deps.openShell({
    logDir,
    term: DEFAULT_COMMAND_TERM,
    instanceId: fa.instanceId,
  })
  try {
    requireRunningInstance(await session.readInstanceStatus(fa.instanceId))
    const command = buildFaCrossHostCheckCommand({
      alignEnvPath: fa.alignEnvPath,
      expectedTtsOrigin: fa.ttsPublicOrigin,
      requireAllowPrivateIps: fa.requireAllowPrivateIps,
      probeUrl,
    })
    const result = await session.exec(fa.instanceId, loginShellCommand(command), {
      timeoutSeconds: DISPATCH_EVIDENCE_TIMEOUT_SECONDS,
      logPath,
    })
    if (result.timedOut) {
      throw new HealthCheckFailedError(
        `FA→TTS 跨机门禁未通过：FA 实例 ${fa.instanceId} 上的核对与探活命令在 ` +
          `${String(DISPATCH_EVIDENCE_TIMEOUT_SECONDS)} 秒内未返回，探测 URL：${probeUrl}。` +
          `未派发；证据日志：${logPath}。`,
      )
    }
    if (result.exitCode === null) {
      throw new EvidenceMissingError(
        `FA→TTS 跨机门禁未通过：FA 实例 ${fa.instanceId} 上的核对命令没有拿到退出码（会话断开）。` +
          `未派发；证据日志：${logPath}。`,
      )
    }
    if (result.exitCode !== 0) {
      throw new EvidenceMissingError(
        `FA→TTS 跨机门禁未通过：FA 实例 ${fa.instanceId} 上的核对命令退出码 ` +
          `${String(result.exitCode)}，期望 0。未派发；证据日志：${logPath}。`,
      )
    }
    const output = parseFaCrossHostCheckOutput(result.stdoutTail)
    if (output.fileStatus !== 'ok') {
      const status = output.fileStatus ?? 'missing'
      throw new EvidenceMissingError(
        `FA→TTS 跨机门禁未通过：FA 实例 ${fa.instanceId} 上 alignServer 的 env 文件 ` +
          `${fa.alignEnvPath}：${remoteStatusLabel(status)}（${status}）。` +
          `未派发；请在 FA 机准备只读可读的 .env 后重试。证据日志：${logPath}。`,
      )
    }
    if (output.allowedOriginsStatus !== 'match') {
      const reason = describeAllowedOriginsFailure(output.allowedOriginsStatus)
      throw new EvidenceMissingError(
        `FA→TTS 跨机门禁未通过：FA 实例 ${fa.instanceId} 上 alignServer 的 env 文件 ` +
          `${fa.alignEnvPath} 中 ${reason}，实时 TTS 公网 origin：${fa.ttsPublicOrigin}。` +
          '未派发；请把该 origin 精确写入 AUDIO_URL_ALLOWED_ORIGINS（不做通配或前缀匹配）后重试。' +
          `证据日志：${logPath}。`,
      )
    }
    if (fa.requireAllowPrivateIps && output.allowPrivateIpsStatus !== 'true') {
      const status = output.allowPrivateIpsStatus ?? 'missing'
      throw new EvidenceMissingError(
        `FA→TTS 跨机门禁未通过：FA 实例 ${fa.instanceId} 上 alignServer 的 env 文件 ` +
          `${fa.alignEnvPath} 中 AUDIO_URL_ALLOW_PRIVATE_IPS 不符合要求（期望 true，允许值 1/true/yes/on）：` +
          `${describeAllowPrivateIpsFailure(status)}（${status}）。未派发；请在 FA 机修正后重试。` +
          `证据日志：${logPath}。`,
      )
    }
    if (output.probe === null) {
      throw new HealthCheckFailedError(
        `FA→TTS 跨机探活未通过：未从 FA 实例 ${fa.instanceId} 拿到内部探测结果，` +
          `探测 URL：${probeUrl}。未派发；证据日志：${logPath}。`,
      )
    }
    if (output.probe.curlExit !== '0') {
      throw new HealthCheckFailedError(
        `FA→TTS 跨机探活未通过：从 FA 实例 ${fa.instanceId} 内部 GET ${probeUrl} 失败` +
          `（${describeCurlExit(output.probe.curlExit)}），期望 HTTP 200。` +
          `未派发；证据日志：${logPath}。`,
      )
    }
    if (output.probe.httpStatus !== '200') {
      const observed = /^[0-9]+$/.test(output.probe.httpStatus)
        ? `HTTP ${output.probe.httpStatus}`
        : `无效状态 ${output.probe.httpStatus}`
      throw new HealthCheckFailedError(
        `FA→TTS 跨机探活未通过：从 FA 实例 ${fa.instanceId} 内部 GET ${probeUrl} 返回 ` +
          `${observed}（不跟随重定向），期望 HTTP 200。未派发；证据日志：${logPath}。`,
      )
    }
    const observedAllowPrivateIps =
      output.allowPrivateIpsStatus === 'true'
        ? true
        : output.allowPrivateIpsStatus === 'false'
          ? false
          : null
    return {
      instanceId: fa.instanceId,
      ttsPublicOrigin: fa.ttsPublicOrigin,
      alignEnvPath: fa.alignEnvPath,
      allowedOriginsMatched: true,
      allowPrivateIpsRequired: fa.requireAllowPrivateIps,
      allowPrivateIps: observedAllowPrivateIps,
      probeUrl,
      probeStatus: 200,
    }
  } finally {
    await session.close()
  }
}

/**
 * 派发前校验实例上的 5s 采样器产物已开始落盘且 sglang 日志路径可读。
 *
 * 走既有 SSH 数据面只读检查：文件必须存在、是普通文件、可读且字节数大于 0。
 * 任一不满足直接抛 `EvidenceMissingError`，不派发、不静默放行。
 */
export async function assertDispatchEvidenceReady(
  deps: AppDependencies,
  options: DispatchEvidenceGateOptions,
): Promise<DispatchEvidenceGateResult> {
  const instanceId = options.instanceId
  if (instanceId.trim().length === 0) {
    throw new ConfigError('instanceId 不能为空。')
  }
  if (options.samplerJsonlPaths.length === 0) {
    throw new ConfigError('samplerJsonlPaths 不能为空：至少给出一个 5s 采样器 JSONL 路径。')
  }
  if (options.sglangLogPaths.length === 0) {
    throw new ConfigError('sglangLogPaths 不能为空：至少给出一个 sglang 日志路径。')
  }
  const samplerPaths = options.samplerJsonlPaths.map((path, index) =>
    assertRemoteAbsolutePath(path, `samplerJsonlPaths[${String(index)}]`),
  )
  const sglangPaths = options.sglangLogPaths.map((path, index) =>
    assertRemoteAbsolutePath(path, `sglangLogPaths[${String(index)}]`),
  )
  const faCheckOptions = resolveFaCrossHostGateOptions(options)
  const logDir = await deps.commandEvidenceDir(DISPATCH_EVIDENCE_EVIDENCE_DIRECTORY, instanceId)
  const logPath = join(logDir, DISPATCH_EVIDENCE_LOG_FILE)
  const session = await deps.openShell({
    logDir,
    term: DEFAULT_COMMAND_TERM,
    instanceId,
  })
  let baseResult: DispatchEvidenceGateResult
  try {
    requireRunningInstance(await session.readInstanceStatus(instanceId))
    const command = buildDispatchEvidenceCheckCommand(samplerPaths, sglangPaths)
    const result = await session.exec(instanceId, loginShellCommand(command), {
      timeoutSeconds: DISPATCH_EVIDENCE_TIMEOUT_SECONDS,
      logPath,
    })
    if (result.timedOut) {
      throw new EvidenceMissingError(
        `派发前采样器与日志门禁未通过：实例 ${instanceId} 上的检查命令在 ` +
          `${String(DISPATCH_EVIDENCE_TIMEOUT_SECONDS)} 秒内未返回。未派发；证据日志：${logPath}。`,
      )
    }
    if (result.exitCode === null) {
      throw new EvidenceMissingError(
        `派发前采样器与日志门禁未通过：实例 ${instanceId} 上的检查命令没有拿到退出码（会话断开）。` +
          `未派发；证据日志：${logPath}。`,
      )
    }
    if (result.exitCode !== 0) {
      throw new EvidenceMissingError(
        `派发前采样器与日志门禁未通过：实例 ${instanceId} 上的检查命令退出码 ` +
          `${String(result.exitCode)}，期望 0。未派发；证据日志：${logPath}。`,
      )
    }
    const lines = parseDispatchEvidenceCheckOutput(result.stdoutTail)
    const expected: Array<{ readonly kind: 'sampler' | 'sglang'; readonly path: string }> = [
      ...samplerPaths.map((path) => ({ kind: 'sampler' as const, path })),
      ...sglangPaths.map((path) => ({ kind: 'sglang' as const, path })),
    ]
    const checks: DispatchEvidenceCheck[] = []
    const failures: string[] = []
    for (const entry of expected) {
      const line = lines.get(evidenceLineKey(entry.kind, entry.path))
      if (line === undefined) {
        failures.push(`${entry.kind} ${entry.path}：远端检查未返回结果`)
        continue
      }
      if (line.status !== 'ok') {
        failures.push(
          `${entry.kind} ${entry.path}：${remoteStatusLabel(line.status)}（${line.status}）`,
        )
        continue
      }
      checks.push({ kind: entry.kind, path: entry.path, bytes: line.bytes })
    }
    if (failures.length > 0) {
      throw new EvidenceMissingError(
        `派发前采样器与日志门禁未通过：${failures.join('；')}。` +
          '未派发；请先启动并确认 5s 采样器已开始落盘、sglang 日志路径可读后重试。' +
          `证据日志：${logPath}。`,
      )
    }
    baseResult = { ok: true, instanceId, checks }
  } finally {
    await session.close()
  }
  if (faCheckOptions === null) {
    return baseResult
  }
  const faCheck = await assertFaCrossHostGate(deps, faCheckOptions)
  return { ...baseResult, faCheck }
}

interface FileInspection {
  readonly ok: boolean
  readonly sizeBytes: number
  readonly reason: string
}

function expectedFsFailure(error: unknown): string | null {
  if (isErrnoCode(error, 'ENOENT')) return '文件不存在'
  if (isErrnoCode(error, 'ENOTDIR')) return '父路径不是目录'
  if (isErrnoCode(error, 'EACCES') || isErrnoCode(error, 'EPERM')) return '不可读'
  return null
}

async function inspectRegularFile(filePath: string): Promise<FileInspection> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) {
      return { ok: false, sizeBytes: 0, reason: '不是普通文件' }
    }
    if (info.size <= 0) {
      return { ok: false, sizeBytes: 0, reason: '文件为空' }
    }
    return { ok: true, sizeBytes: info.size, reason: '' }
  } catch (error: unknown) {
    const expected = expectedFsFailure(error)
    if (expected !== null) {
      return { ok: false, sizeBytes: 0, reason: expected }
    }
    throw error
  }
}

async function sglangLogHasDecodeLine(filePath: string): Promise<boolean> {
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      if (line.includes('Decode batch,') && line.includes('#running-req:')) {
        return true
      }
    }
    return false
  } finally {
    reader.close()
    stream.destroy()
  }
}

async function inspectSamplerJsonl(filePath: string): Promise<string | null> {
  const stream = createReadStream(filePath, { encoding: 'utf8' })
  const reader = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of reader) {
      if (line.trim().length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return '第一行不是合法 JSON，不是 5s 采样器 JSONL'
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return '第一行不是 JSON 对象，不是 5s 采样器 JSONL'
      }
      const record = parsed as Record<string, unknown>
      // 依据 trans_app apps/server/scripts/deploy-usage-sampler.sh：
      // 每行 printf 固定输出 role（角色名）与 gpu_util（GPU 利用率）字段。
      if (
        typeof record['role'] !== 'string' ||
        record['role'].length === 0 ||
        typeof record['gpu_util'] !== 'number' ||
        !Number.isFinite(record['gpu_util'])
      ) {
        return '第一行缺少 role 或 gpu_util 字段，不是 5s 采样器 JSONL'
      }
      return null
    }
    return '文件里没有 JSONL 行'
  } catch (error: unknown) {
    const expected = expectedFsFailure(error)
    if (expected !== null) {
      return expected
    }
    throw error
  } finally {
    reader.close()
    stream.destroy()
  }
}

async function inspectArchivedSglangLog(filePath: string): Promise<string | null> {
  const file = await inspectRegularFile(filePath)
  if (!file.ok) {
    return file.reason
  }
  try {
    const hasDecodeLine = await sglangLogHasDecodeLine(filePath)
    if (!hasDecodeLine) {
      return '未找到 sglang Decode 原始日志行（需同时含 Decode batch, 与 #running-req:）'
    }
    return null
  } catch (error: unknown) {
    const expected = expectedFsFailure(error)
    if (expected !== null) {
      return expected
    }
    throw error
  }
}

async function inspectArchivedSamplerJsonl(filePath: string): Promise<string | null> {
  const file = await inspectRegularFile(filePath)
  if (!file.ok) {
    return file.reason
  }
  return await inspectSamplerJsonl(filePath)
}

const DISCOVERY_SKIPPED_DIRECTORIES = new Set([
  'traces',
  'node_modules',
  'chrome-profile',
  'locks',
])
const DISCOVERY_LOG_EXTENSIONS = new Set(['.log', '.txt'])

async function collectEvidenceCandidates(directory: string): Promise<string[]> {
  const files: string[] = []
  const walk = async (current: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true })
    for (const entry of entries) {
      const fullPath = join(current, entry.name)
      if (entry.isSymbolicLink()) {
        continue
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || DISCOVERY_SKIPPED_DIRECTORIES.has(entry.name)) {
          continue
        }
        await walk(fullPath)
        continue
      }
      if (entry.isFile()) {
        files.push(fullPath)
      }
    }
  }
  await walk(directory)
  files.sort()
  return files
}

function resolveArchiveRelativePath(
  evidenceDir: string,
  rawPath: string,
  label: string,
): string {
  if (rawPath.trim().length === 0) {
    throw new ConfigError(`${label} 不能为空。`)
  }
  if (/[\u0000-\u001f\u007f]/.test(rawPath)) {
    throw new ConfigError(`${label} 不能包含控制字符：${JSON.stringify(rawPath)}。`)
  }
  if (isAbsolute(rawPath)) {
    throw new ConfigError(`${label} 必须是相对证据目录的路径，不能是绝对路径：${rawPath}。`)
  }
  const absolutePath = resolve(evidenceDir, rawPath)
  if (!isInsideOrEqual(evidenceDir, absolutePath)) {
    throw new ConfigError(`${label} 越出证据目录：${rawPath}。`)
  }
  return absolutePath
}

async function inspectEvidenceDirectory(evidenceDir: string): Promise<void> {
  let info
  try {
    info = await stat(evidenceDir)
  } catch (error: unknown) {
    if (isErrnoCode(error, 'ENOENT')) {
      throw new EvidenceMissingError(
        `释放前证据归档门禁未通过：本机证据目录不存在：${evidenceDir}。` +
          `未执行释放；请先把本轮 sglang Decode 原始日志与采样 JSONL 归档到本机证据目录，` +
          `或显式传确认标记 ${CONFIRM_RELEASE_WITHOUT_ARCHIVE_FIELD}: true 后再释放。`,
      )
    }
    throw error
  }
  if (!info.isDirectory()) {
    throw new EvidenceMissingError(
      `释放前证据归档门禁未通过：本机证据目录不是目录：${evidenceDir}。` +
        `未执行释放；请修正 DEPLOYDECK_DEPLOY_DIR，或显式传确认标记 ` +
        `${CONFIRM_RELEASE_WITHOUT_ARCHIVE_FIELD}: true 后再释放。`,
    )
  }
}

function releaseGateFailureMessage(evidenceDir: string, failures: readonly string[]): string {
  return (
    `释放前证据归档门禁未通过（证据目录 ${evidenceDir}）：${failures.join('；')}。` +
    `未执行释放；请先把本轮 sglang Decode 原始日志与采样 JSONL 归档到本机证据目录，` +
    `或显式传确认标记 ${CONFIRM_RELEASE_WITHOUT_ARCHIVE_FIELD}: true 后再释放。`
  )
}

/**
 * 释放（teardown）前的本机证据归档门禁。
 *
 * 默认 Fail Fast：证据目录（部署目录）里必须已有本轮 sglang Decode 原始日志与
 * 采样 JSONL；缺失即抛 `EvidenceMissingError`，不执行释放。调用方显式传
 * `confirmReleaseWithoutArchive: true` 时才可越过校验。
 *
 * 未显式给归档路径时，在证据目录里按内容识别：`*.log`/`*.txt` 中同时含
 * `Decode batch,` 与 `#running-req:` 的行算 sglang 原始日志；`*.jsonl` 中首条
 * 非空记录是带 `role` 与 `gpu_util` 字段的 JSON 对象算采样器产物
 * （依据 trans_app apps/server/scripts/deploy-usage-sampler.sh 固定输出这两个字段）。
 */
export async function assertReleaseArchiveArchived(
  options: ReleaseArchiveGateOptions,
): Promise<ReleaseArchiveGateResult> {
  if (options.confirmReleaseWithoutArchive === true) {
    return {
      mode: 'confirmed-without-archive',
      evidenceDir: options.evidenceDir ?? null,
      sglangDecodeLogPaths: options.archive?.sglangDecodeLogPaths ?? [],
      samplerJsonlPaths: options.archive?.samplerJsonlPaths ?? [],
    }
  }
  if (options.evidenceDir === undefined || options.evidenceDir.trim().length === 0) {
    throw new EvidenceMissingError(
      '释放前证据归档门禁未通过：没有配置本机证据目录（DEPLOYDECK_DEPLOY_DIR），无法核验 sglang Decode 日志与采样 JSONL 是否已归档。' +
        `未执行释放；请配置证据目录并归档本轮证据，或显式传确认标记 ` +
        `${CONFIRM_RELEASE_WITHOUT_ARCHIVE_FIELD}: true 后再释放。`,
    )
  }
  const evidenceDir = resolve(options.evidenceDir)
  await inspectEvidenceDirectory(evidenceDir)
  if (options.archive !== undefined) {
    const sglangPaths = options.archive.sglangDecodeLogPaths
    const samplerPaths = options.archive.samplerJsonlPaths
    if (sglangPaths.length === 0 || samplerPaths.length === 0) {
      throw new ConfigError(
        'archive.sglangDecodeLogPaths 与 archive.samplerJsonlPaths 都必须是非空数组。',
      )
    }
    const failures: string[] = []
    for (const [index, rawPath] of sglangPaths.entries()) {
      const absolutePath = resolveArchiveRelativePath(
        evidenceDir,
        rawPath,
        `archive.sglangDecodeLogPaths[${String(index)}]`,
      )
      const failure = await inspectArchivedSglangLog(absolutePath)
      if (failure !== null) {
        failures.push(`sglang 日志 ${rawPath}：${failure}`)
      }
    }
    for (const [index, rawPath] of samplerPaths.entries()) {
      const absolutePath = resolveArchiveRelativePath(
        evidenceDir,
        rawPath,
        `archive.samplerJsonlPaths[${String(index)}]`,
      )
      const failure = await inspectArchivedSamplerJsonl(absolutePath)
      if (failure !== null) {
        failures.push(`采样 JSONL ${rawPath}：${failure}`)
      }
    }
    if (failures.length > 0) {
      throw new EvidenceMissingError(releaseGateFailureMessage(evidenceDir, failures))
    }
    return {
      mode: 'archived',
      evidenceDir,
      sglangDecodeLogPaths: [...sglangPaths],
      samplerJsonlPaths: [...samplerPaths],
    }
  }
  const candidates = await collectEvidenceCandidates(evidenceDir)
  const sglangMatches: string[] = []
  const samplerMatches: string[] = []
  for (const candidate of candidates) {
    const extension = extname(candidate).toLowerCase()
    if (extension === '.jsonl') {
      const failure = await inspectArchivedSamplerJsonl(candidate)
      if (failure === null) {
        samplerMatches.push(relative(evidenceDir, candidate))
      }
      continue
    }
    if (DISCOVERY_LOG_EXTENSIONS.has(extension)) {
      const failure = await inspectArchivedSglangLog(candidate)
      if (failure === null) {
        sglangMatches.push(relative(evidenceDir, candidate))
      }
    }
  }
  const missing: string[] = []
  if (sglangMatches.length === 0) {
    missing.push(
      '未找到已归档的 sglang Decode 原始日志（*.log/*.txt 中需有含 Decode batch, 与 #running-req: 的行）',
    )
  }
  if (samplerMatches.length === 0) {
    missing.push(
      '未找到已归档的采样 JSONL（*.jsonl 首行需是带 role 与 gpu_util 字段的 JSON 对象）',
    )
  }
  if (missing.length > 0) {
    throw new EvidenceMissingError(releaseGateFailureMessage(evidenceDir, missing))
  }
  return {
    mode: 'archived',
    evidenceDir,
    sglangDecodeLogPaths: sglangMatches,
    samplerJsonlPaths: samplerMatches,
  }
}
