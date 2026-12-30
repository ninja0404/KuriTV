import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultSources, toSource } from '../packages/core/src/sources'
import type { CanonicalMeta, Film, Source } from '../packages/core/src/model'
import { featuredFilms, createFeaturedLoader } from '../packages/core/src/featured'

type ChartSource = Parameters<typeof createFeaturedLoader>[0]
const api = vi.fn<ChartSource['api']>()
const searchSource = vi.fn<ChartSource['searchSource']>()
let loadFeatured: ReturnType<typeof createFeaturedLoader>

const tv = { id: '101', title: '春风', rate: 7.5 }
const movie = { id: '102', title: '归途', rate: 8.7 }
const allSources = defaultSources.map(toSource)
const catalog = allSources.find((s) => s.name === '如意资源')!
const episode = { name: '第01集', url: 'https://video.example.org/1.m3u8' }

function film(source: Source, douban: string, genre = '国产剧', title = '春风'): Film {
  return {
    source,
    douban,
    genre,
    key: douban,
    title,
    note: '',
    summary: '',
    area: '中国大陆',
    image: '',
    year: '2026',
    lines: [{ name: '高清', episodes: [episode] }],
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function canonical(overrides: Partial<CanonicalMeta> = {}): CanonicalMeta {
  return {
    contentClass: 'feature',
    primaryKind: 'movie',
    secondaryKinds: [],
    confidence: 'high',
    genres: ['剧情'],
    regions: ['内地'],
    normTitle: '测试片名',
    ...overrides,
  }
}

describe('热门精选', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })
  beforeEach(() => {
    vi.resetAllMocks()
    loadFeatured = createFeaturedLoader({ api, searchSource })
  })

  it('无 canonical 时核对评分、豆瓣条目与类型，限定国剧，海外电影可入选', () => {
    const show = film(catalog, tv.id)
    const matches = (changes: Partial<Film>) => featuredFilms('tv', tv, [{ ...show, ...changes }])
    expect(matches({})).toEqual([show])
    expect(featuredFilms('tv', { ...tv, rate: 7.49 }, [show])).toEqual([])
    for (const changes of [
      { douban: undefined },
      { douban: '1010' },
      { area: '美国' },
      { area: '' },
      { genre: '大陆综艺' },
      { genre: '国产动漫' },
      { genre: '短剧' },
      { tags: '剧情,真人秀' },
      { title: '春风（预告片）' },
      { note: 'TC抢先版' },
      { source: { ...catalog, kind: 'm3u' as const } },
      { lines: [] },
      { lines: [{ name: '线路', episodes: [] }] },
    ])
      expect(matches(changes)).toEqual([])
    const foreign = { ...film(catalog, movie.id, '悬疑片', movie.title), area: '西班牙' }
    expect(featuredFilms('movie', movie, [foreign])).toEqual([foreign])
    expect(featuredFilms('movie', movie, [{ ...foreign, genre: '动画电影' }])).toEqual([])
  })

  it('优先消费 canonical 元数据，支持高分动画电影并过滤非正片与错类作品', () => {
    const animeMovie = {
      ...film(catalog, movie.id, '动画电影', '千与千寻'),
      area: '日本',
      tags: '动画,奇幻',
      canonical: canonical({
        primaryKind: 'movie',
        secondaryKinds: ['anime'],
        genres: ['动画', '奇幻'],
        regions: ['日本'],
        normTitle: '千与千寻',
      }),
    }
    expect(featuredFilms('movie', movie, [animeMovie])).toHaveLength(1)

    const secondaryMovie = {
      ...animeMovie,
      canonical: canonical({
        primaryKind: 'anime',
        secondaryKinds: ['movie'],
        regions: ['日本'],
        normTitle: '千与千寻',
      }),
    }
    expect(featuredFilms('movie', movie, [secondaryMovie])).toHaveLength(1)

    const animeSeries = {
      ...animeMovie,
      canonical: canonical({ primaryKind: 'anime', secondaryKinds: [], regions: ['日本'] }),
    }
    expect(featuredFilms('movie', movie, [animeSeries])).toEqual([])
    expect(featuredFilms('tv', tv, [{ ...animeSeries, douban: tv.id }])).toEqual([])

    const promo = {
      ...animeMovie,
      canonical: canonical({ contentClass: 'promo', primaryKind: 'movie' }),
    }
    expect(featuredFilms('movie', movie, [promo])).toEqual([])

    const titleSafe = {
      ...film(catalog, movie.id, '犯罪片', '预告犯'),
      area: '日本',
      canonical: canonical({ primaryKind: 'movie', regions: ['日本'], normTitle: '预告犯' }),
    }
    expect(featuredFilms('movie', movie, [titleSafe])).toHaveLength(1)
    expect(featuredFilms('movie', movie, [{ ...titleSafe, note: 'TC抢先版' }])).toEqual([])

    const mainlandTv = {
      ...film(catalog, tv.id, '电视剧', tv.title),
      area: '',
      canonical: canonical({ primaryKind: 'tv', regions: ['内地'], normTitle: tv.title }),
    }
    expect(featuredFilms('tv', tv, [mainlandTv])).toHaveLength(1)
    expect(
      featuredFilms('tv', tv, [
        { ...mainlandTv, canonical: canonical({ primaryKind: 'tv', regions: ['美国'], normTitle: tv.title }) },
      ]),
    ).toEqual([])
  })

  it('剔除花絮、枪版和空地址，保留真实正片，不改变搜索缓存', () => {
    const item = film(catalog, movie.id, '剧情片', movie.title)
    item.lines.unshift({ name: '枪版', episodes: [episode] })
    item.lines[1].episodes.unshift({ ...episode, name: '片花' }, { ...episode, url: '' })
    const [selected] = featuredFilms('movie', movie, [item])
    expect(selected.lines).toEqual([{ name: '高清', episodes: [episode] }])
    expect(item.lines[1].episodes).toHaveLength(3)
  })

  it('扩容至 12 部（剧集与电影各最多 6 部），交错输出并整批发布，不逐条跳动且复用热榜', async () => {
    const tvRows = Array.from({ length: 8 }, (_, i) => ({
      id: String(1001 + i),
      title: '热剧' + i,
      rate: Number((8 + i * 0.1).toFixed(1)),
    }))
    const movieRows = Array.from({ length: 8 }, (_, i) => ({
      id: String(2001 + i),
      title: '电影' + i,
      rate: Number((8.1 + i * 0.1).toFixed(1)),
    }))
    const low = { id: '999', title: '低分', rate: 7.4 }
    api.mockImplementation(async (path) =>
      path === 'charts/tv' ? [low, tvRows[0], ...tvRows] : [low, ...movieRows],
    )
    searchSource.mockImplementation(async (source, title) => {
      expect(source).toBe(catalog)
      const tvHit = tvRows.find((r) => r.title === title)
      if (tvHit) return [film(source, tvHit.id, '内地剧', tvHit.title)]
      const movieHit = movieRows.find((r) => r.title === title)
      if (movieHit) return [film(source, movieHit.id, '剧情片', movieHit.title)]
      return []
    })

    const updates: string[][] = []
    const { signal } = new AbortController()
    const result = await loadFeatured([allSources.at(-1)!, catalog], signal, (picks) =>
      updates.push(picks.map((p) => p.group[0].key)),
    )

    expect(result.error).toBe('')
    expect(result.picks).toHaveLength(12)
    expect(result.picks.filter((p) => p.kind === 'tv')).toHaveLength(6)
    expect(result.picks.filter((p) => p.kind === 'movie')).toHaveLength(6)
    expect(result.picks.map((p) => p.kind)).toEqual([
      'tv',
      'movie',
      'tv',
      'movie',
      'tv',
      'movie',
      'tv',
      'movie',
      'tv',
      'movie',
      'tv',
      'movie',
    ])
    expect(updates[0].length).toBeGreaterThanOrEqual(6)
    expect(updates.at(-1)?.length).toBe(12)
    for (let i = 1; i < updates.length; i++) {
      expect(updates[i].length - updates[i - 1].length).toBeGreaterThanOrEqual(2)
      expect(updates[i].slice(0, updates[i - 1].length)).toEqual(updates[i - 1])
    }

    await loadFeatured([catalog], signal, vi.fn())
    expect(api).toHaveBeenCalledTimes(2)
  })

  it('首屏批窗口 800ms 且凑满至少 2 部才提前发布，单部不提前触发且后续追加保持稳定顺序', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const tvRows = [
      { id: '301', title: '慢剧1', rate: 8.4 },
      { id: '302', title: '慢剧2', rate: 8.3 },
    ]
    const movieRows = [
      { id: '401', title: '慢影1', rate: 8.6 },
      { id: '402', title: '慢影2', rate: 8.5 },
    ]
    const gateTv2 = deferred<Film[]>()
    const gateMovie1 = deferred<Film[]>()
    const gateMovie2 = deferred<Film[]>()

    api.mockImplementation(async (path) => (path === 'charts/tv' ? tvRows : movieRows))
    searchSource.mockImplementation(async (source, title) => {
      if (title === '慢剧1') return [film(source, '301', '国产剧', '慢剧1')]
      if (title === '慢剧2') return gateTv2.promise
      if (title === '慢影1') return gateMovie1.promise
      return gateMovie2.promise
    })

    const updates: string[][] = []
    const work = loadFeatured([catalog], new AbortController().signal, (picks) =>
      updates.push(picks.map((p) => p.group[0].key)),
    )

    await vi.advanceTimersByTimeAsync(850)
    expect(updates).toEqual([])

    gateMovie1.resolve([film(catalog, '401', '剧情片', '慢影1')])
    await vi.advanceTimersByTimeAsync(0)
    expect(updates).toEqual([['301', '401']])

    gateTv2.resolve([film(catalog, '302', '国产剧', '慢剧2')])
    gateMovie2.resolve([film(catalog, '402', '剧情片', '慢影2')])
    const result = await work

    expect(result.picks.map((p) => p.group[0].key)).toEqual(['301', '401', '302', '402'])
    expect(updates.at(-1)).toEqual(['301', '401', '302', '402'])
  })

  it('并发池并行查询同一热榜片的最多 2 个优先片源并聚合多源线路，同时控制最大并发度', async () => {
    const backup = allSources.find((s) => s.name === '非凡资源')!
    const third = allSources.find((s) => s.name === '魔都资源')!
    const tvRows = Array.from({ length: 6 }, (_, i) => ({
      id: String(501 + i),
      title: '并发剧' + i,
      rate: 8.5,
    }))
    const movieRows = Array.from({ length: 6 }, (_, i) => ({
      id: String(601 + i),
      title: '并发影' + i,
      rate: 8.8,
    }))
    api.mockImplementation(async (path) => (path === 'charts/tv' ? tvRows : movieRows))

    let active = 0
    let peak = 0
    searchSource.mockImplementation(async (source, title) => {
      active++
      peak = Math.max(peak, active)
      await new Promise((resolve) => setTimeout(resolve, 10))
      active--
      const tvHit = tvRows.find((r) => r.title === title)
      if (tvHit) return [film(source, tvHit.id, '国产剧', tvHit.title)]
      const movieHit = movieRows.find((r) => r.title === title)
      if (movieHit) return [film(source, movieHit.id, '悬疑片', movieHit.title)]
      return []
    })

    const result = await loadFeatured([third, backup, catalog], new AbortController().signal, vi.fn())
    expect(result.error).toBe('')
    expect(result.picks).toHaveLength(12)
    expect(peak).toBeGreaterThan(2)
    expect(peak).toBeLessThanOrEqual(12)
    expect(result.picks.every((pick) => pick.group.length === 2)).toBe(true)
    expect(
      result.picks.every((pick) => new Set(pick.group.map((item) => item.source.url)).size === 2),
    ).toBe(true)
  })

  it('限制检索请求，无片源或网络异常时说明原因', async () => {
    const { signal } = new AbortController()
    expect((await loadFeatured([], signal, vi.fn())).error).toContain('点播')
    expect(api).not.toHaveBeenCalled()
    const many = Array.from({ length: 30 }, (_, i) => ({ ...tv, title: '标题' + i, id: String(1000 + i) }))
    api.mockImplementation(async (path) => {
      if (path === 'charts/movie') throw Error('断网')
      return many
    })
    searchSource.mockResolvedValue([])
    const result = await loadFeatured(allSources, signal, vi.fn())
    expect(result.error).toContain('电影')
    expect(searchSource.mock.calls.length).toBeLessThanOrEqual(24)
  })

  it('电影榜超时后重试，保留已经展示的国剧及顺序，不重复请求成功的榜单', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { signal } = new AbortController()
    const slow = api.mockImplementation(async (path, _, pending) => {
      if (path === 'charts/tv') return [tv]
      return new Promise((_, reject) => pending!.addEventListener('abort', () => reject(Error('超时'))))
    })
    searchSource.mockImplementation(async (s, title) =>
      title === tv.title ? [film(s, tv.id, '国产剧', tv.title)] : [film(s, movie.id, '悬疑片', movie.title)],
    )
    const update = vi.fn()
    const loading = loadFeatured([catalog], signal, update)
    await vi.advanceTimersByTimeAsync(4000)
    const first = await loading
    expect(first.error).toContain('电影')
    expect(first.picks.map((p) => p.kind)).toEqual(['tv'])
    expect(update).toHaveBeenCalledTimes(1)
    slow.mockResolvedValue([movie])
    const second = await loadFeatured([catalog], signal, update, first.picks)
    expect(second.error).toBe('')
    expect(second.picks.map((p) => p.kind)).toEqual(['tv', 'movie'])
    expect(second.picks[0]).toBe(first.picks[0])
    expect(slow).toHaveBeenCalledTimes(3)
    expect(searchSource).toHaveBeenCalledTimes(2)
  })

  it('一条线路仅含预告时并发命中的另一可用片源直接入选，不把预告当成正片', async () => {
    const backup = allSources.find((s) => s.name === '非凡资源')!
    api.mockImplementation(async (path) => (path === 'charts/tv' ? [tv] : [{ ...movie, rate: 5 }]))
    searchSource.mockImplementation(async (source) => {
      const item = film(source, tv.id, '国产剧', tv.title)
      if (source === catalog) item.lines[0].episodes = [{ ...episode, name: '预告片' }]
      return [item]
    })
    const result = await loadFeatured([backup, catalog], new AbortController().signal, vi.fn())
    expect(result.picks[0]?.group).toHaveLength(1)
    expect(result.picks[0]?.group[0].source).toBe(backup)
  })

  it('主力片源改名后仍按主机名保持精选优先级', async () => {
    const renamed = { ...catalog, name: '我的自定义主力源' }
    const other: Source = { kind: 'cms', name: '普通片源', url: 'https://plain.example.org/api' }
    const requested: string[] = []
    api.mockImplementation(async (path) => (path === 'charts/tv' ? [tv] : []))
    searchSource.mockImplementation(async (source) => {
      requested.push(source.url)
      return source.url === renamed.url ? [film(source, tv.id, '国产剧', tv.title)] : []
    })
    const result = await loadFeatured([other, renamed], new AbortController().signal, vi.fn())
    expect(result.picks).toHaveLength(1)
    expect(requested[0]).toBe(renamed.url)
  })

  it('离开首页中止两个热榜请求，不发布迟到的响应', async () => {
    const abort = new AbortController()
    let resolve!: (rows: (typeof tv)[]) => void
    api.mockReturnValue(new Promise((done) => (resolve = done)))
    const update = vi.fn()
    const work = loadFeatured([catalog], abort.signal, update)
    abort.abort()
    resolve([tv])
    await work
    expect(update).not.toHaveBeenCalled()
    expect(searchSource).not.toHaveBeenCalled()
    expect(api.mock.calls.every(([, , signal]) => signal?.aborted)).toBe(true)
  })
})
