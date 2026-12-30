import { fixtureGroups } from './fixtures/catalog'
import { multiQualityFilm } from './fixtures/films'
import { describe, it, expect } from 'vitest'
import { categoriesFor, types } from '../packages/core/src/categories'
import { channelMatches, channelFilms } from '../packages/core/src/channel'
import { downloadRates } from '../packages/core/src/downloads'
import {
  matchingWorkMembers,
  mergeCatalogGroups,
  releaseDate,
  savedFilm,
  validDoubanId,
  variants,
} from '../packages/core/src/films'
import { clock } from '../packages/core/src/format'
import type { Entry, Job } from '../packages/core/src/model'
import { finished, resumeTime } from '../packages/core/src/playback'
import {
  cloneDefaultSources,
  defaultSources,
  isRemoteKind,
  mergeMissingDefaultSources,
  normalizeSourceUrl,
  sourceAccess,
  toSource,
} from '../packages/core/src/sources'
import { managedSourceSchema } from '../packages/core/src/schemas'
import { asVtt } from '../packages/core/src/subtitles'

describe('媒体模型', () => {
  it('短剧仅展示国产微短剧，排除海外剧、剧情短片、漫剧与缺少产地的记录', () => {
    const drama = {
      ...multiQualityFilm,
      canonical: undefined,
      title: '逆袭',
      area: '中国大陆',
      genre: '反转爽剧',
      cast: '张三 李四',
    }
    const aliasDrama = { ...drama, key: '2', genre: '反转爽文' }
    const all = [
      drama,
      aliasDrama,
      { ...drama, area: '美国' },
      { ...drama, area: '' },
      { ...drama, genre: '剧情' },
      { ...drama, title: '某某动态漫' },
      { ...drama, genre: 'AI漫剧' },
      { ...drama, cast: undefined },
      { ...drama, cast: '未知' },
      { ...drama, cast: ' ' },
      { ...drama, tags: '漫剧,奇幻' },
      { ...drama, lines: [] },
    ]
    expect(channelFilms('短剧', all)).toEqual([drama, aliasDrama])
    expect(channelFilms('搜索', all)).toEqual(all)
  })
  it('短剧只向配置了对应题材的片源发起分类请求，全部默认片源通过严格 Schema 校验并保持合理默认启用分布', () => {
    const huya = defaultSources.find((s) => s.name === '虎牙资源')!
    const subo = defaultSources.find((s) => s.name === '速播资源')!
    const defaults = [huya, subo]
    const ids = (label: string) =>
      categoriesFor(label).map((type) => defaults.map((s) => s.categories![type]))
    expect(ids('短剧')).toEqual([
      [47, 42],
      [43, 38],
      [45, 40],
      [44, 39],
      [42, 37],
      [46, 41],
      [48, 43],
    ])
    expect(ids('动漫')).toEqual([
      [24, 24],
      [25, 25],
      [26, 26],
      [23, 13],
      [undefined, undefined],
    ])
    expect(ids('纪录片')).toEqual([[16, 5]])
    expect(categoriesFor('搜索')).toEqual([])
    expect(categoriesFor('直播')).toEqual([])
    expect(defaultSources.find((s) => s.name === '非凡资源')?.categories?.短剧).toBe(36)
    expect(defaultSources.find((s) => s.name === '西瓜资源')?.categories?.反转爽剧).toBe(42)
    expect(defaultSources.find((s) => s.name === '厂长资源')?.categories?.反转爽剧).toBe(503)
    expect(defaultSources.find((s) => s.name === '暴风资源')?.categories?.反转爽剧).toBe(62)
    expect(defaultSources.find((s) => s.name === '暴风资源')?.categories?.短剧).toBe(58)
    expect(defaultSources.find((s) => s.name === '360 资源')?.categories?.反转爽剧).toBeUndefined()
    expect(defaultSources.find((s) => s.name === '红牛资源')?.categories?.短剧).toBeUndefined()

    expect(defaultSources.length).toBe(48)
    expect(new Set(defaultSources.map((s) => s.name)).size).toBe(defaultSources.length)
    expect(new Set(defaultSources.map((s) => normalizeSourceUrl(s.url))).size).toBe(defaultSources.length)
    for (const item of defaultSources) {
      expect(managedSourceSchema.safeParse(item).success).toBe(true)
      if (sourceAccess(item) === 'proxy') expect(item.enabled).toBe(false)
    }
    const enabled = defaultSources.filter((s) => s.enabled)
    expect(enabled.length).toBeGreaterThanOrEqual(10)
    expect(enabled.length).toBeLessThanOrEqual(18)
    expect(enabled.every((s) => sourceAccess(s) === 'direct')).toBe(true)
    for (const labels of Object.values(types))
      for (const label of labels)
        expect(enabled.some((s) => (s.categories?.[label] ?? 0) > 0)).toBe(true)
  })

  it('片源工具函数正确识别类型、访问模式、规范化 URL、剥离启停状态并增量补回默认片源', () => {
    expect(isRemoteKind('cms')).toBe(true)
    expect(isRemoteKind('m3u')).toBe(true)
    expect(isRemoteKind('archive')).toBe(true)
    expect(isRemoteKind('nasa')).toBe(true)
    expect(isRemoteKind('file')).toBe(false)
    expect(isRemoteKind('studio')).toBe(false)
    expect(isRemoteKind('link')).toBe(false)

    expect(sourceAccess({})).toBe('direct')
    expect(sourceAccess({ access: 'direct' })).toBe('direct')
    expect(sourceAccess({ access: 'proxy' })).toBe('proxy')

    expect(normalizeSourceUrl(' https://example.org/api#top ')).toBe('https://example.org/api')
    for (const bad of ['', 'ftp://example.org', 'https://u:p@example.org/api', 'not-a-url']) {
      expect(() => normalizeSourceUrl(bad)).toThrow()
    }

    const stripped = toSource(defaultSources[0])
    expect('enabled' in stripped).toBe(false)
    expect(stripped.url).toBe(defaultSources[0].url)

    const xigua = defaultSources.find((s) => s.name === '西瓜资源')!
    const staleBuiltin = { ...xigua, categories: { 国产剧: 13 } }
    expect(toSource(staleBuiltin).categories?.反转爽剧).toBe(42)
    const customCms = {
      name: '自建点播',
      kind: 'cms' as const,
      url: 'https://custom-cms.example.org/api.php/provide/vod',
      enabled: true,
      categories: { 国产剧: 99 },
    }
    expect(toSource(customCms).categories).toEqual({ 国产剧: 99 })

    const originalName = defaultSources[0].name
    const originalDramaId = defaultSources[0].categories?.国产剧
    const cloned = cloneDefaultSources()
    cloned[0].name = '已改名'
    if (cloned[0].categories) cloned[0].categories.国产剧 = 999
    expect(defaultSources[0].name).toBe(originalName)
    expect(defaultSources[0].categories?.国产剧).toBe(originalDramaId)

    const custom = {
      name: '自建源',
      kind: 'cms' as const,
      url: 'https://self.example.org/api.php/provide/vod/',
      access: 'proxy' as const,
      enabled: true,
    }
    const editedFirst = { ...cloned[0], name: '自定义虎牙', enabled: false }
    const merged = mergeMissingDefaultSources([custom, editedFirst])
    expect(merged.added).toBe(defaultSources.length - 1)
    expect(merged.next).toHaveLength(defaultSources.length + 1)
    expect(merged.next[0]).toEqual(custom)
    expect(merged.next[1]).toEqual(editedFirst)
    expect(mergeMissingDefaultSources(merged.next).added).toBe(0)
  })
  it('分集短剧要求连续集号和独立地址，缺少主演时要求明确的爽剧题材', () => {
    const episodes = Array.from({ length: 63 }, (_, i) => ({
      name: '第' + (i + 1) + '集',
      url: 'https://test.example.org/' + i + '.m3u8',
    }))
    const drama = {
      ...multiQualityFilm,
      canonical: undefined,
      title: '逆风而行',
      genre: '短剧',
      cast: '小雨',
      area: '内地',
      lines: [{ name: '高清', episodes }],
    }
    const lines = (items: typeof episodes) => ({ ...drama, lines: [{ name: '高清', episodes: items }] })
    const rebirth = { ...drama, cast: '', title: '重生小农女' }
    expect(
      channelFilms('短剧', [
        drama,
        rebirth,
        { ...rebirth, title: '水乡' },
        { ...rebirth, tags: '动态漫' },
        { ...rebirth, area: '美国' },
        { ...rebirth, lines: lines(episodes.slice(0, 12)).lines },
        { ...drama, title: '虚构（AI）' },
        { ...drama, area: '韩国' },
        lines(episodes.slice(0, 12)),
        lines(episodes.slice(1)),
        lines(episodes.map((e) => ({ ...e, name: 'HD中字' }))),
        lines(episodes.map((e) => ({ ...e, url: 'shared' }))),
      ]),
    ).toEqual([drama, rebirth])
  })
  it('同一台的多路直播不重复展示，不合并不同频道', () => {
    const [s, t] = defaultSources.filter((x) => x.kind === 'm3u').map(toSource)
    const a = { ...multiQualityFilm, title: 'CCTV-1 综合', source: s }
    const b = { ...a, source: t }
    const c = { ...b, key: 'new', title: 'CCTV-10 科教' }
    expect(fixtureGroups([a, b, c]).map((g) => g.members)).toEqual([[a, b], [c]])
    expect(channelMatches('CCTV-5+ 体育赛事', '央视5')).toBe(false)
    expect(channelMatches('CCTV-5+ 体育赛事', '中央电视台 5＋')).toBe(true)
    expect(channelMatches('CCTV-4K', 'CCTV4')).toBe(false)
  })
  it('合并同年同名影片，保留原有来源，排除其他年份', () => {
    const f = { ...multiQualityFilm, canonical: undefined, source: toSource(defaultSources[0]) }
    const alt = { ...f, source: toSource(defaultSources[1]) }
    const remake = { ...f, year: '2025', key: 'other' }
    expect(fixtureGroups([f, alt, f, remake]).map((g) => g.members)).toEqual([[f, alt], [remake]])
  })
  it('上映日优先使用当前影片，缺失时可从同片来源或保存的备选中补齐，不改变片库年份', () => {
    const film = {
      ...multiQualityFilm,
      canonical: undefined,
      source: toSource(defaultSources[0]),
      year: '2017',
      douban: '123',
    }
    const alt = { ...film, source: toSource(defaultSources[1]), releaseDate: '2018-01-19' }
    expect(releaseDate({ ...film, releaseDate: '2017-11-17' }, [alt])).toBe('2017-11-17')
    expect(releaseDate(film, [film, alt])).toBe('2018-01-19')
    expect(releaseDate(savedFilm(film, [film, alt]))).toBe('2018-01-19')
    expect(releaseDate(film, [{ ...alt, year: '2018' }])).toBe('2018-01-19')
    expect(film.year).toBe('2017')
  })
  it('不借用同名翻拍或不同豆瓣条目的日期，也不把更新时间和残缺日期当作上映日', () => {
    const film = {
      ...multiQualityFilm,
      canonical: undefined,
      source: toSource(defaultSources[0]),
      year: '2025',
      updated: '2026-01-01 13:20:00',
    }
    const alt = { ...film, source: toSource(defaultSources[1]), releaseDate: '2025-03-08' }
    expect(releaseDate(film)).toBeUndefined()
    expect(releaseDate(film, [{ ...alt, year: '2024' }])).toBeUndefined()
    expect(releaseDate({ ...film, douban: '12' }, [{ ...alt, douban: '34' }])).toBeUndefined()
    expect(
      releaseDate(film, [
        { ...film, douban: '12' },
        { ...alt, douban: '34' },
      ]),
    ).toBeUndefined()
    expect(releaseDate({ ...film, releaseDate: '2025-02-29' }, [alt])).toBe('2025-03-08')
    expect(releaseDate({ ...film, releaseDate: '2025-03' })).toBeUndefined()
  })
  it('收藏和历史保留其他线路，反复切换时不产生嵌套', () => {
    const f = { ...multiQualityFilm, source: toSource(defaultSources[0]) }
    const alt = { ...f, source: toSource(defaultSources[1]) }
    const first = savedFilm(f, [f, alt])
    const second = savedFilm(alt, variants(first))
    expect(variants(second)).toEqual([second, f])
    expect(variants(savedFilm(first, [first]))).toEqual([first, alt])
    expect(second.alternatives![0].alternatives).toBeUndefined()
  })
  it('区分央视 1 与 10，支持中文检索', () => {
    expect(channelMatches('CCTV-1 综合', '央视1')).toBe(true)
    expect(channelMatches('CCTV-10 科教', '央视1')).toBe(false)
    expect(channelMatches('中央 13', 'cctv-13')).toBe(true)
  })
  it('估算近期下载速度，暂停后或进度清零后重新采样', () => {
    const samples = new Map()
    const job = { id: 'test', name: 'test.mp4', done: 0, total: 10000, bytesDone: 0, bytesTotal: 10000, status: 'running' } as Job
    const speed = (now: number, done: number, status: Job['status'] = 'running') =>
      downloadRates(samples, [{ ...job, done, bytesDone: done, status }], now)[0].rate
    expect(speed(300, 0)).toBeUndefined()
    expect(speed(1800, 1500)).toBe(1000)
    expect(speed(2600, 1500, 'paused')).toBeUndefined()
    expect(speed(8000, 2000)).toBeUndefined()
    expect(speed(10000, 6000)).toBe(2000)
    expect(speed(12000, 0)).toBeUndefined()
    expect(speed(27000, 10)).toBeUndefined()
  })

  it('校验有效豆瓣 ID 并过滤全同数字和顺子假串', () => {
    expect(validDoubanId('1291543')).toBe('1291543')
    expect(validDoubanId('0')).toBeUndefined()
    expect(validDoubanId('1111111')).toBeUndefined()
    expect(validDoubanId('88888888')).toBeUndefined()
    expect(validDoubanId('1234567')).toBeUndefined()
    expect(validDoubanId('12345678')).toBeUndefined()
    expect(validDoubanId('9876543')).toBeUndefined()
  })

  it('跨批归并按服务端分组隔离，保留评分中位数并防镜像重复计票', () => {
    const s1 = toSource(defaultSources[0])
    const s2 = toSource(defaultSources[1])
    const s3 = toSource(defaultSources[2])
    const movieA = {
      ...multiQualityFilm,
      key: 'a1',
      title: '功夫',
      year: '2004',
      douban: '1291543',
      rating: 8.8,
      source: s1,
      canonical: {
        contentClass: 'feature' as const,
        primaryKind: 'movie' as const,
        secondaryKinds: [],
        confidence: 'high' as const,
        genres: ['动作', '喜剧'],
        regions: ['中国香港'],
        year: 2004,
        normTitle: '功夫',
        fingerprint: 'fp-1',
      },
    }
    const mirror = { ...movieA, key: 'a2', rating: 9.9, source: s2 }
    const recap = {
      ...movieA,
      key: 'r1',
      rating: 5.0,
      source: s3,
      canonical: { ...movieA.canonical, contentClass: 'recap' as const, fingerprint: 'fp-recap' },
    }
    const groups = fixtureGroups([movieA, mirror, recap])
    expect(groups).toHaveLength(2)
    expect(groups[0].canonical.contentClass).toBe('feature')
    expect(groups[0].independentSources).toBe(1)
    expect(groups[0].rating).toBeCloseTo(9.35)
    expect(groups[1].canonical.contentClass).toBe('recap')

    const page2 = fixtureGroups([
      { ...movieA, key: 'a3', source: s3, canonical: { ...movieA.canonical, fingerprint: 'fp-2' } },
    ])
    const merged = mergeCatalogGroups(groups, page2)
    expect(merged).toHaveLength(2)
    expect(merged[0].members).toHaveLength(3)
  })
  it('跨源作品匹配兼容短剧跨年差、无主演源与 & 分隔演员，并隔离同名异剧与漫剧', () => {
    const s1 = toSource(defaultSources[0])
    const s2 = toSource(defaultSources[1])
    const s3 = toSource(defaultSources[2])
    const base = {
      ...multiQualityFilm,
      key: 'w1',
      title: '玩脱了，随手一撩竟是顶级大佬',
      year: '2026',
      genre: '反转爽剧',
      area: '中国大陆',
      cast: '左铭＆周嘉怡',
      note: '全集',
      source: s1,
      lines: [{ name: 'wjm3u8', episodes: [{ name: '全集', url: 'https://wj.test/all.m3u8' }] }],
      canonical: {
        contentClass: 'feature' as const,
        primaryKind: 'short_drama' as const,
        secondaryKinds: [],
        confidence: 'high' as const,
        genres: ['反转爽剧'],
        regions: ['内地'],
        year: 2026,
        normTitle: '玩脱了，随手一撩竟是顶级大佬',
      },
    }
    const ruyiSeries = {
      ...base,
      key: 'ry1',
      year: '2025',
      genre: '短剧',
      cast: '',
      source: s2,
      lines: [
        {
          name: 'rym3u8',
          episodes: [
            { name: '第01集', url: 'https://ry.test/1.m3u8' },
            { name: '第02集', url: 'https://ry.test/2.m3u8' },
          ],
        },
      ],
      canonical: { ...base.canonical, year: 2025 },
    }
    const juliangSeries = {
      ...ruyiSeries,
      key: 'jl1',
      title: '玩脱了,随手一撩竟是顶级大佬',
      year: '2026',
      cast: '左铭 / 周嘉怡',
      source: s3,
      canonical: { ...base.canonical, normTitle: '玩脱了,随手一撩竟是顶级大佬' },
    }
    const differentCast = { ...juliangSeries, key: 'bad1', cast: '王五 / 赵六' }
    const comicDrama = {
      ...juliangSeries,
      key: 'bad2',
      canonical: { ...base.canonical, primaryKind: 'anime' as const },
    }
    const season2 = {
      ...juliangSeries,
      key: 'bad3',
      canonical: { ...base.canonical, partKey: 's2' },
    }
    const matched = matchingWorkMembers([base], [base, ruyiSeries, juliangSeries, differentCast, comicDrama, season2])
    expect(matched.map((item) => item.key)).toEqual(['ry1', 'jl1'])
  })

  it('跳过已看完的影片，保留有效进度', () => {
    const e: Entry = { film: multiQualityFilm, line: 0, ep: 0, time: 24, duration: 100 }
    expect(resumeTime(e)).toBe(24)
    expect(finished({ ...e, time: 1, duration: 3 })).toBe(false)
    expect(finished({ ...e, time: 1, duration: 100 })).toBe(false)
    expect(finished({ ...e, time: 100, duration: 100 })).toBe(true)
    expect(resumeTime({ ...e, time: 99 })).toBe(0)
    expect(clock(3672)).toBe('1:01:12')
    expect(clock(NaN)).toBe('00:00')
  })
  it('支持带 BOM 的字幕并拒绝无时间戳输入', () => {
    expect(asVtt('\ufeff1\r\n00:01:01,025 --> 00:01:03,400\r\ntest')).toContain(
      '00:01:01.025 --> 00:01:03.400',
    )
    expect(() => asVtt('x')).toThrow()
  })
})
