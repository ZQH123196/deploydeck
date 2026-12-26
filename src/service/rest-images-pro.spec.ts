import { describe, expect, it } from 'vitest'
import { createFixture, INSTANCE_ID } from '../test-support/fixture.js'
import { createPageCoordinator } from './page-coordinator.js'
import { createRestApi } from './rest-api.js'
import { HttpError } from './http-errors.js'
import { ImageNotFoundError } from '../errors.js'

describe('REST API：镜像与 Pro 创建', () => {
  it('images/pro 应用用例走 provider、落记录并释放页面租约', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      pageBusyRetry: { sleep: async () => undefined },
    })

    await expect(api.listImages()).resolves.toEqual({ images: [] })
    await expect(api.getImage('image-missing')).rejects.toBeInstanceOf(ImageNotFoundError)

    const saved = await api.saveImage({ instanceId: INSTANCE_ID, name: 'deps-v1' })
    expect(saved.image).toMatchObject({ imageUuid: 'image-fake', name: 'deps-v1', status: 'saving' })
    expect(saved.recordPath).toContain('save-image-fake.json')
    const waited = await api.saveImage({ instanceId: INSTANCE_ID, name: 'deps-v1', wait: true })
    expect(waited.image.status).toBe('finished')
    expect(fixture.provider.calls).toContain('saveImage')
    expect(fixture.provider.calls).toContain('waitForImage')

    const created = await api.createProInstance({ imageUuid: 'image-fake', region: 'westDC3' })
    expect(created).toMatchObject({
      instanceId: 'pro-fake',
      regionSign: 'westDC3',
      priceYuanPerHour: 1.68,
      imageUuid: 'image-fake',
    })
    expect(created.recordPath).toContain('pro-fake')
    expect(fixture.provider.calls).toContain('createProInstance')
    expect(coordinator.current()).toBeNull()
  })

  it('页面忙时镜像与 Pro 创建抛 CONSOLE_PAGE_BUSY 且不调用 provider', async () => {
    const fixture = await createFixture()
    const coordinator = createPageCoordinator()
    const api = createRestApi({
      createDeps: () => fixture.deps,
      pageCoordinator: coordinator,
      pageBusyRetry: { sleep: async () => undefined },
    })
    const held = coordinator.acquire('other', 60_000)
    try {
      await expect(api.listImages()).rejects.toMatchObject({ code: 'CONSOLE_PAGE_BUSY' })
      await expect(api.createProInstance({ imageUuid: 'image-fake' })).rejects.toMatchObject({
        code: 'CONSOLE_PAGE_BUSY',
      })
      expect(fixture.provider.calls).toEqual([])
    } finally {
      held.release()
    }
  })
})
