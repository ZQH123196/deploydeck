import type { ConsoleTracer } from '../console/trace.js'
import type { Provider } from './provider.js'

/**
 * 给 provider 的每次调用加 trace 范围。
 *
 * 两种用法由 ConsoleTracer.run 自动区分：
 * - 一次性的动作（withProvider 已在外层开录制）：provider 方法成为同一个 trace 里的分组，
 *   整次动作只有一份 trace.zip。
 * - 常驻守护复用的长生命周期会话（不在外层开录制）：每个 provider 方法各自启停一次录制，
 *   不会因为会话一直不关而永远拿不到 trace。
 */
export function withTracedProvider(provider: Provider, tracer: ConsoleTracer): Provider {
  if (!tracer.enabled) {
    return provider
  }
  return {
    id: provider.id,
    capabilities: provider.capabilities,
    listInstances: async (options) =>
      await tracer.run('provider.listInstances', async () => await provider.listInstances(options)),
    powerOn: async (instanceId, mode) =>
      await tracer.run('provider.powerOn', async () => await provider.powerOn(instanceId, mode)),
    powerOff: async (instanceId) =>
      await tracer.run('provider.powerOff', async () => await provider.powerOff(instanceId)),
    readCloneQuota: async (sourceInstanceId) =>
      await tracer.run(
        'provider.readCloneQuota',
        async () => await provider.readCloneQuota(sourceInstanceId),
      ),
    clone: async (request) =>
      await tracer.run('provider.clone', async () => await provider.clone(request)),
    readPriceQuote: async (instanceId, ttlMinutes) =>
      await tracer.run(
        'provider.readPriceQuote',
        async () => await provider.readPriceQuote(instanceId, ttlMinutes),
      ),
    setTimedShutdown: async (instanceId, shutdownAt) =>
      await tracer.run(
        'provider.setTimedShutdown',
        async () => await provider.setTimedShutdown(instanceId, shutdownAt),
      ),
    clearTimedShutdown: async (instanceId) =>
      await tracer.run(
        'provider.clearTimedShutdown',
        async () => await provider.clearTimedShutdown(instanceId),
      ),
    readBalance: async () =>
      await tracer.run('provider.readBalance', async () => await provider.readBalance()),
    destroy: async (instanceId) =>
      await tracer.run('provider.destroy', async () => await provider.destroy(instanceId)),
    waitUntilReady: async (instanceId, timeoutMs) =>
      await tracer.run(
        'provider.waitUntilReady',
        async () => await provider.waitUntilReady(instanceId, timeoutMs),
      ),
    exec: async (instanceId, command, options) =>
      await tracer.run(
        'provider.exec',
        async () => await provider.exec(instanceId, command, options),
      ),
    listImages: async () =>
      await tracer.run('provider.listImages', async () => await provider.listImages()),
    getImage: async (imageUuid) =>
      await tracer.run('provider.getImage', async () => await provider.getImage(imageUuid)),
    saveImage: async (request) =>
      await tracer.run('provider.saveImage', async () => await provider.saveImage(request)),
    waitForImage: async (imageUuid, options) =>
      await tracer.run(
        'provider.waitForImage',
        async () => await provider.waitForImage(imageUuid, options),
      ),
    createProInstance: async (request) =>
      await tracer.run(
        'provider.createProInstance',
        async () => await provider.createProInstance(request),
      ),
  }
}
