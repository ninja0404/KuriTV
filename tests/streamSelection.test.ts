import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createClient,
  formatQualityLabel,
  formatQualityShort,
  formatRouteDisplayList,
  groupQualityTiers,
  matchQualityHeight,
  parseQualityHeight,
  qualityTier,
  type PlatformAdapter,
} from '@kuritv/core'

function setup() {
  vi.useFakeTimers()
  const client = createClient(
    { credentials: 'include', mediaToken: () => 'session' } as PlatformAdapter,
    '/api',
    vi.fn(),
  )
  const signal = new AbortController().signal
  const fetcher = vi.fn<(path: string, options: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', fetcher)
  return { client, signal, fetcher }
}

const hd = 'https://example.org/hd.m3u8'
const sd = 'https://example.org/sd.m3u8'
const mp4 = 'https://example.org/show.mp4'
const segment = 'https://example.org/first.ts'
const proxy = (url: string) => '../media?url=' + encodeURIComponent(url) + '&token=ignored'
const playlist = (url: string) => new Response('#EXTM3U\n#EXTINF:6,\n' + proxy(url))
const vod = (url: string, tags = '') =>
  new Response('#EXTM3U\n' + tags + '#EXTINF:6,\n' + proxy(url) + '\n#EXT-X-ENDLIST\n')
const master = (extras = '') =>
  new Response(
    '#EXTM3U\n' +
      extras +
      '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080\nindex.m3u8?url=' +
      encodeURIComponent(hd) +
      '\n' +
      '#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=1280x720\n' +
      proxy(sd),
  )
const root = 'https://example.org/master.m3u8'
const bytes = () => new Response(new Uint8Array(128 * 1024).fill(71), { status: 206 })
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('同集自动选源', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it.each([
    [80, root],
    [300, sd],
  ] as const)('实测带宽决定能否优先高清，高清分段耗时 %i ms', async (ms, expected) => {
    const { client, signal, fetcher } = setup()
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(root)) return master()
      if (path === client.media(hd)) return playlist(segment)
      if (path === client.media(sd)) return playlist('https://example.org/low.ts')
      await delay(path === client.media(segment) ? ms : 50)
      return bytes()
    })
    const pending = client.selectStream(
      [sd, root],
      signal,
      new Map([
        [sd, 720],
        [root, 2160],
      ]),
    )
    await vi.advanceTimersByTimeAsync(350)
    expect(await pending).toBe(expected)
    expect(client.streamHeights(root)).toEqual([1080, 720])
    expect(client.streamVariant(root, 1080)).toBe(hd)
    expect(fetcher).toHaveBeenCalledWith(
      client.media(segment),
      expect.objectContaining({
        headers: { Range: 'bytes=0-131071' },
        credentials: 'include',
        redirect: 'error',
      }),
    )
    expect(
      await client.selectStream(
        [sd, root],
        signal,
        new Map([
          [sd, 720],
          [root, 2160],
        ]),
      ),
    ).toBe(expected)
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('手选画质只探测明确匹配的子清单，保留分离音轨的 master', async () => {
    const { client, signal, fetcher } = setup()
    fetcher
      .mockResolvedValueOnce(master('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a"\n'))
      .mockResolvedValueOnce(playlist(segment))
      .mockResolvedValueOnce(bytes())
    expect(await client.selectStream([root, mp4], signal, new Map([[mp4, 1080]]), 720)).toBe(root)
    expect(fetcher.mock.calls.map(([p]) => p)).toEqual([root, sd, segment].map((u) => client.media(u)))
    expect(client.streamVariant(root, 720)).toBeUndefined()
    expect(await client.selectStream([root], signal, undefined, 2160)).toBeUndefined()
    client.dispose()
    expect(client.streamHeights(root)).toEqual([])
  })

  it('测速过期后画质依然可见，再次选择时刷新带签名的地址', async () => {
    const { client, signal, fetcher } = setup()
    for (const token of ['old', 'new']) {
      const url = hd + '?sign=' + token
      fetcher
        .mockResolvedValueOnce(
          new Response('#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=1920x1080,BANDWIDTH=4000000\n' + proxy(url)),
        )
        .mockResolvedValueOnce(playlist(segment))
        .mockResolvedValueOnce(bytes())
      expect(await client.selectStream([root], signal, undefined, 1080)).toBe(root)
      await vi.advanceTimersByTimeAsync(25000)
      expect(client.streamHeights(root)).toEqual([1080])
      expect(client.streamVariant(root, 1080)).toBe(url)
    }
    expect(fetcher).toHaveBeenCalledTimes(6)
  })

  it('候选较多时优先请求手选的档位，拒绝 HTML，源站忽略 Range 时及时取消数据流', async () => {
    const { client, signal, fetcher } = setup()
    const wrong = Array.from({ length: 7 }, (_, i) => mp4 + '?v=' + i)
    const fake = mp4 + '?fake'
    const cancelled = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(71))
      },
      cancel: cancelled,
    })
    fetcher.mockImplementation(async (path) =>
      path === client.media(mp4)
        ? new Response(body, { headers: { 'Content-Type': 'video/mp4' } })
        : new Response('<html>error</html>', { headers: { 'Content-Type': 'text/html' } }),
    )
    const hints = new Map([
      [fake, 1080],
      [mp4, 1080],
    ] as const)
    expect(await client.selectStream([...wrong, fake, mp4], signal, hints, 1080)).toBe(mp4)
    expect(cancelled).toHaveBeenCalledOnce()
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('排除无效响应、外链和空分段，慢源不阻塞有效的 MP4', async () => {
    const { client, signal, fetcher } = setup()
    let stopped = false
    fetcher.mockImplementation(async (path, options) => {
      if (path === client.media(hd)) return new Response('#EXTM3U\n#EXTINF:5,\nhttps://other.example/1.ts')
      if (path === client.media(root)) return new Response('拒绝', { status: 403 })
      if (path === client.media(sd)) return new Response('')
      if (path === client.media(mp4)) return bytes()
      return new Promise((_, reject) =>
        options.signal!.addEventListener('abort', () => {
          stopped = true
          reject(options.signal!.reason)
        }),
      )
    })
    expect(await client.selectStream([root, hd, sd, 'file:x'], signal)).toBeUndefined()
    expect(fetcher).toHaveBeenCalledTimes(3)
    const result = client.selectStream([mp4, mp4, 'https://example.org/slow.mp4'], signal)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toBe(mp4)
    expect(stopped).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(5)
  })

  it('限制并发和总时长，切集、退出客户端后丢弃迟到结果', async () => {
    const { client, signal, fetcher } = setup()
    const urls = Array.from({ length: 12 }, (_, i) => mp4 + '?v=' + i)
    fetcher.mockImplementation(() => new Promise(() => {}))
    const pending = client.selectStream(urls, signal)
    expect(fetcher).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(5100)
    expect(await pending).toBeUndefined()
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(6)
    expect(fetcher.mock.calls.every(([, o]) => o.signal!.aborted)).toBe(true)
    const cancel = new AbortController()
    const first = client.selectStream(urls, cancel.signal)
    cancel.abort()
    expect(await first).toBeUndefined()
    const last = client.selectStream(urls, signal)
    client.dispose()
    expect(await last).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('只看清单即可列出下载画质，播放选项仍保留分离音轨', async () => {
    const { client, signal, fetcher } = setup()
    fetcher
      .mockResolvedValueOnce(master())
      .mockResolvedValueOnce(master('#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a"\n'))
    expect(await client.inspectStream(root, signal)).toEqual([1080, 720])
    expect(await client.inspectStream(root, signal)).toEqual([1080, 720])
    expect(await client.inspectStream(hd, signal)).toEqual([])
    expect(client.streamHeights(hd)).toEqual([1080, 720])
    expect(client.streamVariant(hd, 1080)).toBeUndefined()
    expect(await client.inspectStream(mp4, signal)).toEqual([])
    expect(await client.selectDownload([hd], signal)).toBeUndefined()
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual([client.media(root), client.media(hd)])
  })

  it('画质清单全部同时查询，区分无可选画质和请求失败，关闭时取消所有检查', async () => {
    const { client, signal, fetcher } = setup()
    fetcher.mockResolvedValueOnce(vod(segment)).mockResolvedValueOnce(new Response(null, { status: 403 }))
    expect(await client.inspectStream(hd, signal)).toEqual([])
    await expect(client.inspectStream(root, signal)).rejects.toThrow('无法读取播放清单')
    fetcher.mockImplementation(() => new Promise(() => {}))
    const checks = Array.from({ length: 8 }, (_, i) => client.inspectStream(root + '?episode=' + i, signal))
    expect(fetcher).toHaveBeenCalledTimes(10)
    client.dispose()
    expect((await Promise.all(checks)).flat()).toEqual([])
    expect(fetcher).toHaveBeenCalledTimes(10)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('复用分块测速数据识别未标注的单档画质，播放严格匹配，下载不超出上限', async () => {
    const { client, signal, fetcher } = setup()
    const ts = Buffer.alloc(188)
    ts.write(
      '47410030075000007b0c7e00000001e00000808005210007d8610000000109f0000000016764001eacd940b43db011000003000100000300300f162d960000000168ebe3cb22c0',
      'hex',
    )
    const film = Buffer.alloc(108)
    film.write('0000006c6d6f6f76000000647472616b0000005c746b6864', 'hex')
    film.writeUInt16BE(1920, 100)
    film.writeUInt16BE(1080, 104)
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(hd)) return vod(segment)
      const data = path === client.media(mp4) ? film : ts
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(data.subarray(0, 40))
            controller.enqueue(data.subarray(40))
            controller.close()
          },
        }),
      )
    })
    expect(await client.selectStream([hd], signal)).toBe(hd)
    expect(client.streamHeights(hd)).toEqual([480])
    expect(client.streamVariant(hd, 480)).toBe(hd)
    expect(await client.inspectStream(hd, signal)).toEqual([480])
    expect(await client.selectStream([hd], signal, undefined, 480)).toBe(hd)
    expect(await client.selectStream([hd], signal, undefined, 720)).toBeUndefined()
    expect(await client.selectDownload([mp4], signal, undefined, 720)).toBeUndefined()
    expect(client.streamHeights(mp4)).toEqual([1080])
    expect(client.streamVariant(mp4, 1080)).toBe(mp4)
    expect(await client.inspectStream(mp4, signal)).toEqual([1080])
    expect(fetcher.mock.calls.map(([path]) => path)).toEqual(
      [hd, segment, mp4].map((url) => client.media(url)),
    )
  })

  it('冷连接拿到首段后允许部分取样，不必等满 128 KiB', async () => {
    const { client, signal, fetcher } = setup()
    const cancel = vi.fn()
    fetcher.mockImplementation(async (path) => {
      if (path !== client.media(mp4)) return new Response(null, { status: 404 })
      await delay(1250)
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(4096).fill(71))
          },
          cancel,
        }),
      )
    })
    const playing = client.selectStream([mp4, hd, sd, root], signal)
    const downloading = client.selectDownload([mp4], signal)
    await vi.advanceTimersByTimeAsync(1600)
    expect(await playing).toBe(mp4)
    expect(await downloading).toEqual({ url: mp4 })
    expect(cancel).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('子清单也作为独立线路时，主清单高度优先于同地址的模糊提示', async () => {
    const { client, signal, fetcher } = setup()
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(root)) return master()
      if (path === client.media(hd)) return vod(segment)
      if (path === client.media(segment)) return bytes()
      return new Response(null, { status: 404 })
    })
    const hints = new Map([[hd, 720]])
    expect(await client.selectDownload([hd, root], signal, hints, 720)).toBeUndefined()
    expect(await client.selectDownload([hd, root], signal, hints)).toEqual({ url: hd, height: 1080 })
  })

  it('下载选择实际子清单，最高档不可达时改用较低档，不探测超出上限的子清单', async () => {
    const { client, signal, fetcher } = setup()
    const low = 'https://example.org/low.ts'
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(root)) return master()
      if (path === client.media(hd)) return vod(segment)
      if (path === client.media(sd)) return vod(low)
      if (path === client.media(segment)) return new Response(null, { status: 403 })
      return bytes()
    })
    expect(await client.selectDownload([root], signal, undefined, 720)).toEqual({ url: sd, height: 720 })
    expect(fetcher.mock.calls.map(([path]) => path)).not.toContain(client.media(hd))
    expect(await client.selectDownload([root], signal)).toEqual({ url: sd, height: 720 })
    expect(fetcher.mock.calls.map(([path]) => path)).toContain(client.media(segment))
    expect(await client.selectDownload([root], signal, undefined, 480)).toBeUndefined()
  })

  it('下载遍历所有符合画质的线路，优先同档最快的，其次较低档，最后未知原画', async () => {
    const { client, signal, fetcher } = setup()
    const urls = Array.from({ length: 10 }, (_, i) => mp4 + '?line=' + i)
    const hints = new Map(urls.map((url, i) => [url, i === 0 ? 2160 : i === 1 ? 720 : 1080]))
    let peak = 0,
      running = 0
    fetcher.mockImplementation(async (path) => {
      peak = Math.max(peak, ++running)
      await delay(path === client.media(urls[9]) ? 20 : 100)
      running--
      return bytes()
    })
    const result = client.selectDownload([...urls, mp4], signal, hints, 1080)
    await vi.advanceTimersByTimeAsync(1000)
    expect(await result).toEqual({ url: urls[9], height: 1080 })
    expect(peak).toBe(3)
    expect(fetcher).toHaveBeenCalledTimes(10)
    fetcher.mockImplementation(async () => bytes())
    expect(await client.selectDownload(urls, signal, hints)).toEqual({ url: urls[0], height: 2160 })
    expect(await client.selectDownload([mp4, urls[1]], signal, hints, 1080)).toEqual({
      url: urls[1],
      height: 720,
    })
    expect(await client.selectDownload([urls[0], mp4], signal, hints, 1080)).toEqual({ url: mp4 })
    expect(await client.selectDownload([urls[0]], signal, hints, 1080)).toBeUndefined()
  })

  it('不下载直播或受限清单，较长的点播清单也能读取完整结尾', async () => {
    const { client, signal, fetcher } = setup()
    fetcher
      .mockResolvedValueOnce(playlist(segment))
      .mockResolvedValueOnce(vod(segment, '#EXT-X-KEY:METHOD=AES-128\n'))
    expect(await client.selectDownload([root, sd], signal)).toBeUndefined()
    expect(fetcher).toHaveBeenCalledTimes(2)
    fetcher
      .mockResolvedValueOnce(
        vod(segment, '#EXTINF:6,\n' + proxy(segment) + '\n' + '# comment\n'.repeat(7000)),
      )
      .mockResolvedValueOnce(bytes())
    expect(await client.selectDownload([hd], signal)).toEqual({ url: hd })
  })

  it('下载根清单和测速共享并发，调高时立即补位，降低时在途请求不中断', async () => {
    const { client, signal, fetcher } = setup()
    const finishes: (() => void)[] = []
    let manifests = 0
    fetcher.mockImplementation(async (path, request) => {
      if (path === '/api/downloads') {
        if (JSON.parse(request.body as string).limit === 7) return new Response(null, { status: 503 })
        return Response.json([])
      }
      if (path.includes('index.m3u8')) {
        manifests++
        return vod(segment + '?line=' + manifests)
      }
      await new Promise<void>((resolve) => finishes.push(resolve))
      return bytes()
    })
    const setLimit = (limit: number | null) => client.downloadJobs({ action: 'concurrency', limit })
    await setLimit(2)
    const result = client.selectDownload(
      Array.from({ length: 9 }, (_, i) => hd + '?line=' + i),
      signal,
    )
    expect(manifests).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(manifests).toBe(9)
    expect(finishes).toHaveLength(2)
    await expect(setLimit(7)).rejects.toThrow()
    expect(finishes).toHaveLength(2)
    await setLimit(6)
    expect(finishes).toHaveLength(6)
    await setLimit(1)
    for (const finish of finishes.splice(0, 5)) finish()
    await vi.advanceTimersByTimeAsync(1)
    expect(finishes).toHaveLength(1)
    await setLimit(null)
    expect(finishes).toHaveLength(4)
    for (const finish of finishes) finish()
    expect(await result).toBeDefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('下载候选超时后继续检查后续线路，取消丢弃已测结果并清除排队请求', async () => {
    const { client, signal, fetcher } = setup()
    const urls = Array.from({ length: 7 }, (_, i) => mp4 + '?line=' + i)
    fetcher.mockImplementation((path) =>
      path === client.media(mp4) ? Promise.resolve(bytes()) : new Promise(() => {}),
    )
    const result = client.selectDownload([...urls.slice(0, 3), mp4], signal)
    await vi.advanceTimersByTimeAsync(10000)
    expect(await result).toEqual({ url: mp4 })
    const controller = new AbortController()
    const cancelled = client.selectDownload([mp4, ...urls], controller.signal)
    await vi.advanceTimersByTimeAsync(50)
    controller.abort()
    expect(await cancelled).toBeUndefined()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('按标准清晰度档位归档显示，同时保留真实 height 支持同档精准切流', async () => {
    expect(formatQualityShort(2160)).toBe('4K')
    expect(formatQualityShort(2048)).toBe('4K')
    expect(formatQualityShort(1080)).toBe('1080P')
    expect(formatQualityShort(1040)).toBe('1080P')
    expect(formatQualityShort(720)).toBe('720P')
    expect(formatQualityShort(704)).toBe('720P')
    expect(formatQualityShort(480)).toBe('480P')
    expect(formatQualityShort(464)).toBe('480P')
    expect(formatQualityShort(360)).toBe('360P')
    expect(formatQualityShort(0)).toBe('')

    expect(formatQualityLabel(2160)).toBe('4K 超清')
    expect(formatQualityLabel(1040)).toBe('1080P 蓝光')
    expect(formatQualityLabel(720)).toBe('720P 高清')
    expect(formatQualityLabel(480)).toBe('480P 标清')
    expect(formatQualityLabel(360)).toBe('360P 流畅')
    expect(parseQualityHeight('4K 超清')).toBe(2160)
    expect(parseQualityHeight('1080p')).toBe(1080)
    expect(qualityTier(1040)).toBe(1080)

    const grouped = groupQualityTiers([1040, 2160, 1080, 720, 464, 360])
    expect(grouped).toEqual([
      { tier: 2160, height: 2160, heights: [2160], shortLabel: '4K', label: '4K 超清' },
      { tier: 1080, height: 1080, heights: [1080, 1040], shortLabel: '1080P', label: '1080P 蓝光' },
      { tier: 720, height: 720, heights: [720], shortLabel: '720P', label: '720P 高清' },
      { tier: 480, height: 464, heights: [464], shortLabel: '480P', label: '480P 标清' },
      { tier: 360, height: 360, heights: [360], shortLabel: '360P', label: '360P 流畅' },
    ])
    expect(matchQualityHeight([1040, 720], 1080)).toBe(1040)
    expect(matchQualityHeight([1080, 1040], 1040)).toBe(1040)
    expect(matchQualityHeight([720, 480], 1080)).toBeUndefined()

    const { client, signal, fetcher } = setup()
    const widescreen = 'https://example.org/1040.m3u8'
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(root)) {
        return new Response(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4200000,RESOLUTION=1920x1040\n' + proxy(widescreen),
        )
      }
      if (path === client.media(widescreen)) return playlist(segment)
      return bytes()
    })
    expect(await client.selectStream([root], signal, undefined, 1080)).toBe(root)
    expect(client.streamHeights(root)).toEqual([1040])
    expect(client.streamVariant(root, 1080)).toBe(widescreen)
    expect(client.streamVariant(root, 720)).toBeUndefined()
  })

  it('片源线路列表展示真实片源名与清晰度，同片源多线路附线路名区分', () => {
    expect(
      formatRouteDisplayList([
        { sourceName: '魔都资源', lineName: '主线', height: 1080 },
        { sourceName: '非凡资源', lineName: '高清', height: 720 },
      ]).map((item) => item.fullLabel),
    ).toEqual(['魔都资源 · 1080P', '非凡资源 · 720P'])

    expect(
      formatRouteDisplayList([
        { sourceName: '魔都资源', lineName: '主线', height: 1080 },
        { sourceName: '魔都资源', lineName: '备用', height: 1080 },
        { sourceName: '非凡资源', lineName: 'm3u8', height: 720 },
      ]).map((item) => item.fullLabel),
    ).toEqual(['魔都资源 · 主线 · 1080P', '魔都资源 · 备用 · 1080P', '非凡资源 · 720P'])

    expect(
      formatRouteDisplayList([
        { sourceName: '魔都资源', lineName: '高清', height: 1080 },
        { sourceName: '魔都资源', lineName: '高清', height: 1080 },
      ]).map((item) => item.fullLabel),
    ).toEqual(['魔都资源 · 线路 1 · 1080P', '魔都资源 · 线路 2 · 1080P'])

    expect(
      formatRouteDisplayList([
        { sourceName: '魔都资源', lineName: '1080p', height: 1080 },
        { sourceName: '魔都资源', lineName: '720p', height: 720 },
      ]).map((item) => item.fullLabel),
    ).toEqual(['魔都资源 · 1080P', '魔都资源 · 720P'])
  })

  it('冷连接 2.3s 在多候选场景下不再超时，快源保持 550ms 快速收口', async () => {
    const { client, signal, fetcher } = setup()
    const cold = 'https://example.org/cold.m3u8'
    const coldSeg = 'https://example.org/cold.ts'
    const hang = (i: number) => 'https://example.org/hang-' + i + '.m3u8'
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(cold)) {
        await delay(1100)
        return playlist(coldSeg)
      }
      if (path === client.media(coldSeg)) {
        await delay(1200)
        return bytes()
      }
      return new Promise(() => {})
    })
    const coldPending = client.selectStream([hang(1), hang(2), cold, hang(3)], signal)
    await vi.advanceTimersByTimeAsync(2850)
    expect(await coldPending).toBe(cold)
    expect(vi.getTimerCount()).toBe(0)

    const fast = 'https://example.org/fast.m3u8'
    const fastSeg = 'https://example.org/fast.ts'
    fetcher.mockImplementation(async (path) => {
      if (path === client.media(fast)) {
        await delay(40)
        return playlist(fastSeg)
      }
      if (path === client.media(fastSeg)) {
        await delay(40)
        return bytes()
      }
      return new Promise(() => {})
    })
    let fastSettled: string | undefined
    const fastPending = client
      .selectStream([fast, hang(4), hang(5), hang(6)], signal)
      .then((value) => (fastSettled = value))
    await vi.advanceTimersByTimeAsync(640)
    expect(fastSettled).toBe(fast)
    expect(await fastPending).toBe(fast)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('清单有效但分片采样超时返回高画质降级候选，且优先级严格低于完整测速线路', async () => {
    const { client, signal, fetcher } = setup()
    const hdSlow = 'https://example.org/hd-slow.m3u8'
    const sdSlow = 'https://example.org/sd-slow.m3u8'
    const blockedLine = 'https://example.org/blocked.m3u8'
    const hdSeg = 'https://example.org/hd-slow.ts'
    const sdSeg = 'https://example.org/sd-slow.ts'
    const blockedSeg = 'https://example.org/blocked.ts'

    fetcher.mockImplementation(async (path) => {
      if (path === client.media(hdSlow)) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n' + proxy(hd))
      }
      if (path === client.media(hd)) return playlist(hdSeg)
      if (path === client.media(sdSlow)) return playlist(sdSeg)
      if (path === client.media(blockedLine)) return vod(blockedSeg, '#EXT-X-KEY:METHOD=AES-128\n')
      return new Promise(() => {})
    })

    const allTimedOut = client.selectStream([sdSlow, hdSlow, blockedLine], signal, new Map([[sdSlow, 720]]))
    await vi.advanceTimersByTimeAsync(4500)
    expect(await allTimedOut).toBe(hdSlow)

    const blockedOnly = client.selectStream([blockedLine], signal)
    await vi.advanceTimersByTimeAsync(4500)
    expect(await blockedOnly).toBeUndefined()

    const targetMismatch = client.selectStream([sdSlow], signal, new Map([[sdSlow, 720]]), 1080)
    await vi.advanceTimersByTimeAsync(4500)
    expect(await targetMismatch).toBeUndefined()

    client.dispose()

    const { client: second, signal: signal2, fetcher: fetcher2 } = setup()
    const okLine = 'https://example.org/ok-720.m3u8'
    const okSeg = 'https://example.org/ok-720.ts'
    fetcher2.mockImplementation(async (path) => {
      if (path === second.media(hdSlow)) {
        return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080\n' + proxy(hd))
      }
      if (path === second.media(hd)) return playlist(hdSeg)
      if (path === second.media(hdSeg)) {
        await delay(50)
        return new Response('<html>504 Gateway Time-out</html>', {
          status: 504,
          headers: { 'Content-Type': 'text/html' },
        })
      }
      if (path === second.media(okLine)) {
        await delay(500)
        return playlist(okSeg)
      }
      if (path === second.media(okSeg)) {
        await delay(700)
        return bytes()
      }
      return new Response(null, { status: 404 })
    })
    const degraded504 = second.selectStream([hdSlow], signal2)
    await vi.advanceTimersByTimeAsync(60)
    expect(await degraded504).toBe(hdSlow)
    const mixed = second.selectStream([hdSlow, okLine], signal2, new Map([[okLine, 720]]))
    await vi.advanceTimersByTimeAsync(1250)
    expect(await mixed).toBe(okLine)
    expect(vi.getTimerCount()).toBe(0)
  })
})
