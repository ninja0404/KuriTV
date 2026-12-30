import { fixtureGroups } from './fixtures/catalog'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createClient,
  episodeQueue,
  external,
  startEpisode,
  type Film,
  type PlatformAdapter,
} from '@kuritv/core'

const video = (key: string, name = '第02集') =>
  'https://example.org/' + key + '/' + encodeURIComponent(name) + '.m3u8'
function series(key: string, names = ['第01集', '第02集']): Film {
  return {
    ...external(
      '同一部剧',
      names.map((name) => ({ name, url: video(key, name) })),
      'link',
    ),
    year: '2022',
    key,
    source: { kind: 'cms', name: key, url: 'https://' + key + '.example.org/' },
  }
}
const source = series('a')
const current = source.lines[0].episodes[1]
const other = series('b', ['EP2', 'EP1'])

function setup() {
  const client = createClient(
    { credentials: 'include', mediaToken: () => 'session' } as PlatformAdapter,
    '/prefix/api',
    vi.fn(),
  )
  const request = vi.fn<(path: string, options: RequestInit) => Promise<Response>>()
  vi.stubGlobal('fetch', request)
  return { client, request, controller: new AbortController() }
}

const segment = 'https://example.org/seg.ts'
const playlist = () => new Response('#EXTM3U\n#EXTINF:5,\n../media?url=' + encodeURIComponent(segment))
const bytes = () => new Response(new Uint8Array([71]), { status: 206 })

describe('同集换源', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('末集跨源只匹配相同编号的正片，不把特别篇、分段或合集作为替代', () => {
    const finale = series('finale', ['第02集（大结局）'])
    const candidate = series('candidate', ['第02集特别篇', '第02集（下）', 'ＥＰ 02 END', '第01集'])
    const extras = series('extras', ['1-2集', '第2期', '第02集花絮', '全2集'])
    const rows = episodeQueue([extras, candidate])
    const found = startEpisode(rows, { film: finale, line: 0, ep: 0, time: 30, duration: 90 })
    expect(found).toMatchObject({ film: candidate, line: 0, ep: 2, url: video('candidate', 'ＥＰ 02 END') })
    expect(rows.find((row) => row.number === 2)?.routes).toEqual([found])
  })

  it('保留倒序线路真实索引，聚合隔离同名异年与异剧，冲突豆瓣、重复或缺集的地址不参与测速，失效线路不被选中', async () => {
    const { client, request, controller } = setup()
    const grouped = fixtureGroups([
      source,
      other,
      other,
      series('missing', ['第01集']),
      { ...series('new'), year: '2023' },
      { ...series('diff'), title: '另一部剧' },
      series('bad'),
    ])
    const rows = episodeQueue([
      { ...source, douban: '1291543' },
      ...grouped[0].members.slice(1),
      { ...series('conflict'), douban: '26752088' },
    ])
    const routes = rows[1].routes
    const urls = routes.map((r) => r.url)
    expect(urls).toEqual([current.url, video('b', 'EP2'), video('bad')])
    expect(episodeQueue([source])[1].routes).toHaveLength(1)
    request.mockImplementation(async (path) => {
      if (path === client.media(video('b', 'EP2'))) return playlist()
      if (path === client.media(segment)) return bytes()
      return new Response('', { status: 404 })
    })
    const selected = await client.selectStream(urls, controller.signal)
    expect(routes.find((r) => r.url === selected)).toMatchObject({ film: other, line: 0, ep: 0 })
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('最多同时探测三路，遇到失败继续排队的同集线路，成功后停止慢请求', async () => {
    vi.useFakeTimers()
    const { client, request, controller } = setup()
    const urls = episodeQueue([source, other, series('c'), series('d')])[1].routes.map((r) => r.url)
    const stopped = vi.fn()
    request.mockImplementation(async (path, { signal }) => {
      if (path === client.media(current.url))
        return new Promise<Response>((_, reject) =>
          signal!.addEventListener('abort', () => {
            stopped()
            reject(signal!.reason)
          }),
        )
      if (path === client.media(video('d'))) return playlist()
      if (path === client.media(segment)) return bytes()
      throw new Error('断开连接')
    })
    const pending = client.selectStream(urls, controller.signal)
    expect(request).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(600)
    expect(await pending).toBe(video('d'))
    expect(stopped).toHaveBeenCalledOnce()
    expect(controller.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('首段超时时中止慢采样并保留有效清单候选，切集时中止请求不再继续选线', async () => {
    vi.useFakeTimers()
    const { client, request, controller } = setup()
    request.mockImplementation(async (path) =>
      path === client.media(segment) ? new Promise<Response>(() => {}) : playlist(),
    )
    const pending = client.selectStream([current.url], controller.signal)
    await vi.advanceTimersByTimeAsync(4500)
    expect(await pending).toBe(current.url)
    expect(request.mock.calls[1][1].signal?.aborted).toBe(true)
    const next = client.selectStream([video('next')], controller.signal)
    await vi.advanceTimersByTimeAsync(0)
    controller.abort()
    expect(await next).toBeUndefined()
    expect(request.mock.calls[3][1].signal?.aborted).toBe(true)
    expect(await client.selectStream([video('other')], controller.signal)).toBeUndefined()
    expect(request).toHaveBeenCalledTimes(4)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('主清单、相对子清单和首段均使用当前节点代理前缀和令牌', async () => {
    const { client, request, controller } = setup()
    const sub = video('sub')
    request
      .mockResolvedValueOnce(
        new Response(
          '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000\nindex.m3u8?url=' +
            encodeURIComponent(sub) +
            '&token=stale',
        ),
      )
      .mockResolvedValueOnce(playlist())
      .mockResolvedValueOnce(bytes())
    expect(await client.selectStream([current.url], controller.signal)).toBe(current.url)
    const root = '/prefix/api/media'
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      root + '/index.m3u8?url=' + encodeURIComponent(current.url) + '&token=session',
      root + '/index.m3u8?url=' + encodeURIComponent(sub) + '&token=session',
      root + '?url=' + encodeURIComponent(segment) + '&token=session',
    ])
    expect(request.mock.calls[2][1].headers).toEqual({ Range: 'bytes=0-131071' })
    expect(request.mock.calls.every(([, opts]) => opts.credentials === 'include')).toBe(true)
  })

  it('清单或分片异常时不声称可用，不能跟随任意非代理地址', async () => {
    const { client, request, controller } = setup()
    const check = () => client.selectStream([current.url], controller.signal)
    request.mockResolvedValueOnce(new Response('denied', { status: 403 }))
    expect(await check()).toBeUndefined()
    request.mockResolvedValueOnce(new Response('#EXTM3U\n#EXTINF:3,\nhttps://other.example.net/segment.ts'))
    expect(await check()).toBeUndefined()
    request
      .mockResolvedValueOnce(playlist())
      .mockResolvedValueOnce(new Response('unavailable', { status: 502 }))
    expect(await check()).toBeUndefined()
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      client.media(current.url),
      client.media(current.url),
      client.media(current.url),
      client.media(segment),
    ])
  })
})
