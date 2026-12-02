import { describe, expect, it } from 'vitest'
import { decodeClientFrames, decodeServerFrames, encodeFrame } from './protocol.js'

describe('服务协议：客户端帧', () => {
  it('一条完整请求按行解出，argv 与 cwd 原样保留', () => {
    const line = encodeFrame({ type: 'exec', id: 'r1', argv: ['power', 'abc', '--on'], cwd: '/tmp/x' })

    const decoded = decodeClientFrames(line)

    expect(decoded.frames).toEqual([
      { type: 'exec', id: 'r1', argv: ['power', 'abc', '--on'], cwd: '/tmp/x' },
    ])
    expect(decoded.rest).toBe('')
  })

  it('半行留到下一次，不当成完整请求', () => {
    const line = encodeFrame({ type: 'exec', id: 'r1', argv: ['status'], cwd: '/tmp' })

    const decoded = decodeClientFrames(line.slice(0, 12))

    expect(decoded.frames).toEqual([])
    expect(decoded.rest).toBe(line.slice(0, 12))
  })

  it('坏 JSON 抛错，不静默丢弃', () => {
    expect(() => decodeClientFrames('{oops\n')).toThrow()
  })

  it('缺 argv 抛错', () => {
    expect(() => decodeClientFrames('{"type":"exec","id":"r1","cwd":"/tmp"}\n')).toThrow()
  })

  it('未知请求类型抛错', () => {
    expect(() => decodeClientFrames('{"type":"stop","id":"r1","argv":[],"cwd":"/tmp"}\n')).toThrow()
  })
})

describe('服务协议：服务端帧', () => {
  it('流输出与退出码按行解出', () => {
    const text = encodeFrame({ type: 'stream', id: 'r1', stream: 'stdout', text: 'ok\n' })
      + encodeFrame({ type: 'exit', id: 'r1', code: 2 })

    const decoded = decodeServerFrames(text)

    expect(decoded.frames).toEqual([
      { type: 'stream', id: 'r1', stream: 'stdout', text: 'ok\n' },
      { type: 'exit', id: 'r1', code: 2 },
    ])
    expect(decoded.rest).toBe('')
  })

  it('退出帧缺数字退出码抛错', () => {
    expect(() => decodeServerFrames('{"type":"exit","id":"r1","code":"x"}\n')).toThrow()
  })

  it('未知输出流抛错', () => {
    expect(() => decodeServerFrames('{"type":"stream","id":"r1","stream":"stderr2","text":""}\n')).toThrow()
  })
})
