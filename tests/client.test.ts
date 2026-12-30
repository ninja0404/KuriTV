import { taxonomyQuery } from '../packages/ui-web/src/discover/useSourceTaxonomies'
import { createAppQueryClient } from '../packages/ui-web/src/storage/query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createClient,
  type ManagedSource,
  type PlatformAdapter,
  type SourceCheckResult,
  type StreamBatch,
  type StreamGroupsEvent,
} from '@kuritv/core'

const platform: PlatformAdapter = {
  id: 'web',
  appVersion: '0.2.0',
  connect: async () => '/api',
  saveScreenshot: async () => false,
}

function sseResponse(chunks: (string | Uint8Array<ArrayBuffer>)[]) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  })
}

const frame = (name: string, data: unknown) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
const queries = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    kind: 'cms' as const,
    url: 'https://source-' + i + '.test/api',
    query: '功夫',
    page: 1,
  }))
const batch = (index: number) => frame('batch', { ...queries(index + 1)[index], index, films: [] })
const finalGroups = (total: number) => frame('groups', { groups: [], completed: total, total, final: true })
const done = frame('done', {})

describe('SSE 流式检索与源分类探测客户端', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('流式解码 batch / groups / done，只在收齐分组后通知完成', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        sseResponse([
          ': keep-alive\n\n',
          'event: batch\ndata: {"index":0,"kind":"cms","url":"https://a.test/api","films":[{"key":"1","title":"功夫","image":"","genre":"动作","year":"2004","summary":"","note":"HD","lines":[]}]}\n\n',
          'event: groups\ndata: {"groups":[{"id":"douban:1291543","canonical":{"contentClass":"feature","primaryKind":"movie","secondaryKinds":[],"confidence":"high","genres":["动作"],"regions":["中国香港"],"year":2004,"normTitle":"功夫"},"independentSources":1,"rating":8.8,"score":1580,"members":[{"key":"1","title":"功夫","image":"","genre":"动作","year":"2004","summary":"","note":"HD","lines":[],"source":{"name":"测试源","kind":"cms","url":"https://a.test/api"}}]}],"completed":1,"total":1,"final":true}\n\n',
          'event: done\ndata: {}\n\n',
        ]),
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = createClient(platform, 'https://node.test/api', vi.fn())
    const req = {
      queries: [
        { kind: 'cms' as const, url: 'https://a.test/api', sourceName: '测试源', query: '功夫', page: 1 },
      ],
      query: '功夫',
      mode: 'search' as const,
      concurrency: 6,
    }

    const batches: StreamBatch[] = []
    const groupsEvents: StreamGroupsEvent[] = []
    let doneCount = 0
    await client.streamSearch(req, {
      onBatch: (b) => batches.push(b),
      onGroups: (g) => groupsEvents.push(g),
      onDone: () => doneCount++,
    })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://node.test/api/search/stream')
    expect(batches).toHaveLength(1)
    expect(batches[0].films[0].title).toBe('功夫')
    expect(groupsEvents).toHaveLength(1)
    expect(groupsEvents[0].groups[0].id).toBe('douban:1291543')
    expect(doneCount).toBe(1)

    expect(groupsEvents[0].final).toBe(true)
    client.dispose()
  })

  it('超过单批上限仍检索全部片源，保持全局索引、去重分组和一次完成通知', async () => {
    const req = { queries: queries(130), concurrency: 4, mode: 'search' as const }
    const posted: number[] = []
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as typeof req
      const total = payload.queries.length
      posted.push(total)
      expect(payload.concurrency).toBe(4)
      const source = payload.queries.at(-1)!
      const film = {
        key: '1',
        title: '功夫',
        lines: [],
        image: '',
        year: '2004',
        genre: '动作',
        summary: '',
        note: '',
      }
      const frames = payload.queries.map((q, index) =>
        frame('batch', { ...q, index, films: q === source ? [film] : [] }),
      )
      const canonical = {
        contentClass: 'feature',
        primaryKind: 'movie',
        secondaryKinds: [],
        genres: ['动作'],
        regions: [],
        confidence: 'high',
        normTitle: '功夫',
      }
      const groups = [
        { id: 'work', canonical, members: [{ ...film, source }], independentSources: 1, score: 100 },
      ]
      return sseResponse([
        ...frames.reverse(),
        frame('groups', { groups, completed: total, total, final: true }),
        done,
      ])
    })
    vi.stubGlobal('fetch', fetchMock)
    const client = createClient(platform, '/api', vi.fn())
    const snapshots: StreamGroupsEvent[] = []
    const onDone = vi.fn()
    const result = await client.streamSearch(req, { onGroups: (e) => snapshots.push(e), onDone })
    expect(posted).toEqual([128, 2])
    expect(result.batches.map((b) => req.queries[b.index].url)).toEqual(result.batches.map((b) => b.url))
    expect(new Set(result.batches.map((b) => b.index)).size).toBe(130)
    expect(snapshots.map((s) => [s.completed, s.total, s.final])).toEqual([
      [128, 130, false],
      [130, 130, true],
    ])
    expect(result.groups).toHaveLength(1)
    expect(result.groups[0].independentSources).toBe(2)
    expect(result.groups?.[0].members.map((m) => m.source.url)).toEqual([
      req.queries[127].url,
      req.queries[129].url,
    ])
    expect(onDone).toHaveBeenCalledTimes(1)
    client.dispose()
  })

  it.each([
    ['提前断开', [batch(0)]],
    ['缺少 done', [batch(0), batch(1), finalGroups(2)]],
    ['缺少最终分组', [batch(0), batch(1), done]],
    ['批次重复', [batch(0), batch(0), finalGroups(2), done]],
    ['索引越界', [batch(0), batch(2), finalGroups(2), done]],
    ['进度错误', [batch(0), batch(1), finalGroups(1), done]],
  ] as const)('检索流%s时保留已返回的批次，拒绝完成且不缓存', async (_label, frames) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(sseResponse([...frames])))
    const client = createClient(platform, '/api', vi.fn())
    const req = { queries: queries(2) }
    const onBatch = vi.fn()
    const onDone = vi.fn()
    await expect(client.streamSearch(req, { onBatch, onDone })).rejects.toThrow(/检索/)
    expect(onBatch.mock.calls[0][0].index).toBe(0)
    expect(onDone).not.toHaveBeenCalled()
    client.dispose()
  })

  it('检索取消后不再发起下一批请求', async () => {
    const controller = new AbortController()
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(sseResponse([batch(0), done]))
    vi.stubGlobal('fetch', fetchMock)
    const client = createClient(platform, '/api', vi.fn())
    const req = { queries: queries(129) }
    const task = client.streamSearch(req, { onBatch: () => controller.abort() }, controller.signal)
    await expect(task).rejects.toMatchObject({ name: 'AbortError' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    client.dispose()
  })

  it('中文、跨行数据与 CRLF 分隔符逐字节到达时仍能正确检索', async () => {
    const text = [
      ': keep-alive',
      '',
      'event: batch',
      'data: {"index":0,"kind":"cms","url":"https://source-0.test/api",',
      'data: "films":[{"title":"功夫"}]}',
      '',
      finalGroups(1) + done,
    ]
      .join('\n')
      .replaceAll('\n', '\r\n')
    const chunks = Array.from(new TextEncoder().encode(text), (byte) => Uint8Array.of(byte))
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(sseResponse(chunks)))
    const client = createClient(platform, '/api', vi.fn())
    const result = await client.streamSearch({ queries: queries(1) }, {})
    expect(result.batches[0].films[0].title).toBe('功夫')
    client.dispose()
  })

  it('局部片源失败时保留结果并允许重新请求', async () => {
    const req = { queries: queries(2) }
    const reply = [
      batch(0),
      frame('batch', { ...req.queries[1], index: 1, films: [], error: '超时' }),
      finalGroups(2),
      done,
    ]
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(sseResponse(reply))
      .mockResolvedValueOnce(sseResponse([batch(0), batch(1), finalGroups(2), done]))
    vi.stubGlobal('fetch', fetchMock)
    const client = createClient(platform, '/api', vi.fn())
    const failed = await client.streamSearch(req, {})
    expect(failed.batches[1].error).toBe('超时')
    await client.streamSearch(req, {})
    expect(fetchMock).toHaveBeenCalledTimes(2)
    client.dispose()
  })

  it('probeSource 并发失败后清除共享任务，可再次请求且无未处理的拒绝', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('片源不可用', { status: 502 }))
      .mockResolvedValueOnce(Response.json({ categories: { 动作: [1] } }))
    vi.stubGlobal('fetch', fetchMock)
    const client = createClient(platform, '/api', vi.fn())
    const url = 'https://source.test/api'
    const cache = createAppQueryClient()
    const probe = () => cache.fetchQuery(taxonomyQuery(client, url))
    const tasks = [probe(), probe()]
    await Promise.all(tasks.map((task) => expect(task).rejects.toThrow('片源不可用')))
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await expect(probe()).resolves.toMatchObject({ categories: { 动作: [1] } })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    client.dispose()
  })

  it('probeSource 请求 POST /sources/probe，缓存并去重并发调用', async () => {
    const taxonomy = {
      url: 'https://custom.test/api',
      probedAt: 1700000000,
      categories: { 悬疑: [21, 35] },
      parents: { 电影: 1 },
      childrenByParent: { '1': [6, 21, 35] },
    }
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify(taxonomy), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const client = createClient(platform, 'https://node.test/api', vi.fn())
    const cache = createAppQueryClient()
    const query = taxonomyQuery(client, taxonomy.url)
    const [a, b] = await Promise.all([cache.fetchQuery(query), cache.fetchQuery(query)])
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock.mock.calls[0][0]).toBe('https://node.test/api/sources/probe')
    expect(a).toEqual(taxonomy)
    expect(b).toEqual(taxonomy)
    expect(cache.getQueryData(query.queryKey)).toEqual(taxonomy)
    cache.removeQueries({ queryKey: query.queryKey })
    fetchMock.mockResolvedValueOnce(Response.json({ ...taxonomy, probedAt: 123 }))
    expect(await cache.fetchQuery(query)).toMatchObject({ probedAt: 123 })
    expect(fetchMock).toHaveBeenCalledTimes(2)

    client.dispose()
  })

  it('checkSource 支持全部远程类型，对 archive 传入非空关键词', async () => {
    const bodies: Array<{ kind: string; url: string; query: string; page: number }> = []
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return Response.json([])
    })
    vi.stubGlobal('fetch', fetchMock)

    const client = createClient(platform, '/api', vi.fn())
    await client.checkSource('cms', 'https://a.test/api')
    await client.checkSource('m3u', 'https://b.test/list.m3u')
    await client.checkSource('nasa', 'https://images-api.nasa.gov/search')
    await client.checkSource('archive', 'https://archive.org/advancedsearch.php')

    expect(bodies).toEqual([
      { kind: 'cms', url: 'https://a.test/api', query: '', page: 1 },
      { kind: 'm3u', url: 'https://b.test/list.m3u', query: '', page: 1 },
      { kind: 'nasa', url: 'https://images-api.nasa.gov/search', query: '', page: 1 },
      { kind: 'archive', url: 'https://archive.org/advancedsearch.php', query: 'film', page: 1 },
    ])
    client.dispose()
  })

  it('checkSourcesStream 流式解码结果、裁剪冗余字段且不缓存', async () => {
    const sent: Array<{ sources: Array<{ name: string; kind: string; url: string }> }> = []
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      sent.push(JSON.parse(String(init?.body)))
      return sseResponse([
        ': keep-alive\n\n',
        frame('result', { url: 'https://a.test/api', ok: true, latencyMs: 120 }),
        frame('result', {
          url: 'https://b.test/list.m3u',
          ok: false,
          latencyMs: 510,
          error: '片源返回 HTTP 404',
        }),
        frame('done', { total: 2, ok: 1, failed: 1 }),
      ])
    })
    vi.stubGlobal('fetch', fetchMock)

    const client = createClient(platform, 'https://node.test/api', vi.fn())
    const sources: ManagedSource[] = [
      {
        name: '源A',
        kind: 'cms',
        url: 'https://a.test/api',
        access: 'direct',
        enabled: true,
        categories: { 动作: 6 },
      },
      {
        name: '源B',
        kind: 'm3u',
        url: 'https://b.test/list.m3u',
        access: 'proxy',
        enabled: false,
      },
    ]

    const first: SourceCheckResult[] = []
    await client.checkSourcesStream(sources, (r) => first.push(r))
    const second: SourceCheckResult[] = []
    await client.checkSourcesStream(sources, (r) => second.push(r))

    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock.mock.calls[0][0]).toBe('https://node.test/api/sources/check/stream')
    expect(sent[0]).toEqual({
      sources: [
        { name: '源A', kind: 'cms', url: 'https://a.test/api' },
        { name: '源B', kind: 'm3u', url: 'https://b.test/list.m3u' },
      ],
    })
    expect(first).toEqual([
      { url: 'https://a.test/api', ok: true, latencyMs: 120 },
      { url: 'https://b.test/list.m3u', ok: false, latencyMs: 510, error: '片源返回 HTTP 404' },
    ])
    expect(second).toEqual(first)
    client.dispose()
  })

  it('checkSourcesStream 空列表跳过请求，超过 128 自动分片，取消立即中断', async () => {
    const posted: number[] = []
    const fetchMock = vi.fn<typeof fetch>(async (_input, init) => {
      const payload = JSON.parse(String(init?.body)) as {
        sources: Array<{ name: string; kind: string; url: string }>
      }
      posted.push(payload.sources.length)
      const frames = payload.sources.map((s) => frame('result', { url: s.url, ok: true, latencyMs: 10 }))
      frames.push(frame('done', { total: payload.sources.length, ok: payload.sources.length, failed: 0 }))
      return sseResponse(frames)
    })
    vi.stubGlobal('fetch', fetchMock)

    const client = createClient(platform, '/api', vi.fn())
    await client.checkSourcesStream([], vi.fn())
    expect(fetchMock).not.toHaveBeenCalled()

    const batch = Array.from({ length: 130 }, (_, i) => ({
      name: `S${i}`,
      kind: 'cms' as const,
      url: `https://s${i}.test/api`,
    }))
    const seen: string[] = []
    await client.checkSourcesStream(batch, (r) => seen.push(r.url))
    expect(posted).toEqual([128, 2])
    expect(seen).toHaveLength(130)

    const controller = new AbortController()
    let callsAfterAbort = 0
    await expect(
      client.checkSourcesStream(
        batch,
        () => {
          callsAfterAbort += 1
          controller.abort()
        },
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(callsAfterAbort).toBe(1)
    expect(posted).toEqual([128, 2, 128])
    client.dispose()
  })

  it.each([
    ['缺少 done', [frame('result', { url: 'https://a.test/api', ok: true, latencyMs: 12 })]],
    [
      '汇总不匹配',
      [
        frame('result', { url: 'https://a.test/api', ok: true, latencyMs: 12 }),
        frame('done', { total: 2, ok: 1, failed: 1 }),
      ],
    ],
  ] as const)('checkSourcesStream 遇到%s时报错并保留已回调结果', async (_label, frames) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(sseResponse([...frames])))
    const client = createClient(platform, '/api', vi.fn())
    const received: SourceCheckResult[] = []
    await expect(
      client.checkSourcesStream([{ name: 'A', kind: 'cms', url: 'https://a.test/api' }], (r) =>
        received.push(r),
      ),
    ).rejects.toThrow(/片源检测/)
    expect(received).toHaveLength(1)
    client.dispose()
  })

  it('checkSourcesStream 处理 401 未鉴权与非 SSE 响应', async () => {
    const onUnauthorized = vi.fn()
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('需要节点访问密码', { status: 401 }))
      .mockResolvedValueOnce(
        new Response('ok', { status: 200, headers: { 'Content-Type': 'application/json' } }),
      )
    vi.stubGlobal('fetch', fetchMock)

    const client = createClient(platform, '/api', onUnauthorized)
    const target = [{ name: 'A', kind: 'cms' as const, url: 'https://a.test/api' }]
    await expect(client.checkSourcesStream(target, vi.fn())).rejects.toThrow('需要节点访问密码')
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
    await expect(client.checkSourcesStream(target, vi.fn())).rejects.toThrow(/事件流/)
    client.dispose()
  })
})
