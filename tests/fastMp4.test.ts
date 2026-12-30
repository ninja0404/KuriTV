import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRange, startFastMp4, trimBefore } from '../packages/player-web/src/fastMp4'

describe('MP4 分段范围', () => {
  it('关键帧稀疏时保留当前解码所需的完整画面组', () => {
    const keys = [0, 20, 40]
    const highRate = 3 * 1024 * 1024
    expect(trimBefore(keys, 13.5, highRate)).toBe(0)
    expect(trimBefore(keys, 27.99, highRate)).toBe(0)
    expect(trimBefore(keys, 28, highRate)).toBeCloseTo(19.99)
    expect(trimBefore([0, 2, 4, 6, 8], 14.5, highRate)).toBeCloseTo(5.99)
    expect(trimBefore([], 32, highRate)).toBe(0)
  })
  it('回看窗口按视频码率控制在约 24 MiB，最长保留三分钟', () => {
    const keys = Array.from({ length: 201 }, (_, i) => i)
    expect(trimBefore(keys, 200, 512 * 1024)).toBeCloseTo(151.99)
    expect(trimBefore(keys, 200, 64 * 1024)).toBeCloseTo(19.99)
  })
  it('大文件按字节定位并允许末尾短分片', () => {
    expect(readRange('bytes 0-524287/7000000000', 0)).toEqual({ length: 524288, total: 7000000000 })
    expect(readRange('bytes 6999999998-6999999999/7000000000', 6999999998, 7000000000)).toEqual({
      length: 2,
      total: 7000000000,
    })
  })
  it('拒绝错位、越界、超长、未知或发生变化的文件', () => {
    for (const header of [null, 'bytes 0-3/*', 'bytes 1-2/8', 'bytes 0-8/8', 'bytes 0-524288/800000']) {
      expect(() => readRange(header, 0)).toThrow()
    }
    expect(() => readRange('bytes 0-3/8', 0, 7)).toThrow()
    expect(() => readRange('bytes 4-2/8', 4)).toThrow()
    expect(() => readRange('bytes 0-2/99999999999999999999', 0)).toThrow()
  })
})

describe('高速播放生命周期', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })
  async function mount(fetcher: typeof fetch, retry = vi.fn()) {
    const source = new EventTarget()
    vi.stubGlobal('window', globalThis)
    vi.stubGlobal('fetch', fetcher)
    vi.stubGlobal(
      'MediaSource',
      class {
        constructor() {
          return source
        }
      },
    )
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:session')
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const video = Object.assign(new EventTarget(), { src: '', removeAttribute: vi.fn(), load: vi.fn() })
    const error = vi.fn()
    const controller = new AbortController()
    await startFastMp4(video as unknown as HTMLVideoElement, '/movie', 0, controller.signal, error, retry)
    expect(video.src).toBe('blob:session')
    source.dispatchEvent(new Event('sourceopen'))
    return { controller, error, video, revoke }
  }
  it('片源忽略 Range 时停止，明确提示可改为 2×', async () => {
    const { error, revoke } = await mount(async () => new Response('not a range'))
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1))
    expect(error.mock.calls[0][0]).toMatch(/分段读取.*2×/)
    expect(revoke).toHaveBeenCalledOnce()
  })
  it('短暂网关错误只重新请求一次相同范围，请求失败时保留播放位置', async () => {
    const retry = vi.fn()
    const ranges: string[] = []
    const { video, error } = await mount(async (_, init) => {
      ranges.push(new Headers(init?.headers).get('Range')!)
      return new Response(null, { status: 502 })
    }, retry)
    Object.assign(video, { currentTime: 183, readyState: 2 })
    await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
    expect(ranges).toEqual(['bytes=0-1048575', 'bytes=0-1048575'])
    expect(retry).toHaveBeenCalledOnce()
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/HTTP 502/), 183)
  })
  it('拒绝访问与源站指定的等待期内不重试', async () => {
    for (const status of [403, 503]) {
      const retry = vi.fn()
      const { error } = await mount(
        async () => new Response(null, { status, headers: { 'Retry-After': '30' } }),
        retry,
      )
      await vi.waitFor(() => expect(error).toHaveBeenCalledOnce())
      expect(retry).not.toHaveBeenCalled()
    }
  })
  it('丢包或截断时不向解析器提供不完整分段', async () => {
    const { error } = await mount(
      async () =>
        new Response('x', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-15/100' },
        }),
    )
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/不完整.*2×/), 0))
  })
  it('收到相同大小但版本不同的分段立即停止', async () => {
    let index = 0
    const { error } = await mount(async () => {
      const start = index++ * 8
      return new Response(new Uint8Array([0, 0, 0, 8, 102, 114, 101, 101]), {
        status: 206,
        headers: { 'Content-Range': `bytes ${start}-${start + 7}/16`, ETag: `"${index}"` },
      })
    })
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/文件发生变化.*2×/), 0))
    expect(index).toBe(2)
  })
  it('无响应的请求超时后只提示一次，并释放播放资源', async () => {
    vi.useFakeTimers()
    const { error, revoke } = await mount(
      (_, init) =>
        new Promise((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason)),
        ),
    )
    await vi.advanceTimersByTimeAsync(30000)
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/超时.*2×/), 0)
    expect(error).toHaveBeenCalledTimes(1)
    expect(revoke).toHaveBeenCalledOnce()
  })
  it('切源中止在途请求，回收 URL，不覆盖新片源或报错', async () => {
    let request: AbortSignal | null | undefined
    const { controller, error, video, revoke } = await mount((_, init) => {
      request = init?.signal
      return new Promise((_, reject) => request?.addEventListener('abort', () => reject(request?.reason)))
    })
    expect(request?.aborted).toBe(false)
    video.src = 'blob:next'
    controller.abort()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(request?.aborted).toBe(true)
    expect(revoke).toHaveBeenCalledWith('blob:session')
    expect(video.removeAttribute).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })
})
