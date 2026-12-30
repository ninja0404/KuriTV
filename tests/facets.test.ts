import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SEARCH_TABS,
  dramaSources,
  facetsFor,
  isCollection,
  matchesPrimaryCategory,
  matchesSearchRegion,
  matchesSearchTab,
  matchesSearchYear,
  primaryFacetFor,
  yearBands,
} from '../packages/core/src/facets'
import type { CanonicalMeta, Film } from '../packages/core/src/model'

const film = (fields: Partial<Film> = {}): Film => ({
  source: { kind: 'cms', name: '片源', url: 'https://source.test/api' },
  key: '1',
  title: '示例影片',
  genre: '国产剧',
  image: '',
  summary: '',
  year: '',
  note: '',
  lines: [],
  ...fields,
})

const canonical = (patch: Partial<CanonicalMeta> = {}): CanonicalMeta => ({
  contentClass: 'feature',
  primaryKind: 'movie',
  secondaryKinds: [],
  confidence: 'high',
  genres: [],
  regions: [],
  normTitle: '示例影片',
  ...patch,
})

describe('静态标准筛选骨架与无损匹配', () => {
  afterEach(() => vi.useRealTimers())

  it('各点播频道第 0ms 返回固定行数与稳定词表，不随批次内容跳动', () => {
    expect(primaryFacetFor('电影')?.label).toBe('类型')
    expect(primaryFacetFor('电影')?.options).toContain('其他')
    expect(facetsFor('电影').map((f) => f.label)).toEqual(['地区', '年份'])

    expect(primaryFacetFor('电视剧')?.label).toBe('地区')
    expect(facetsFor('电视剧').map((f) => f.label)).toEqual(['题材', '年份', '进度'])

    expect(primaryFacetFor('短剧')?.label).toBe('题材')
    expect(primaryFacetFor('短剧')?.options).toEqual([
      '全部',
      '反转爽剧',
      '现代都市',
      '言情总裁',
      '穿越年代',
      '古装仙侠',
      '重生民国',
      '脑洞悬疑',
    ])
    expect(facetsFor('短剧').map((f) => f.label)).toEqual(['形态', '年份'])

    expect(primaryFacetFor('动漫')?.label).toBe('分类')
    expect(primaryFacetFor('动漫')?.options).toEqual(['全部', '国漫', '日韩动漫', '欧美动漫', '动画电影', '港台动漫'])
    expect(facetsFor('动漫').map((f) => f.label)).toEqual(['题材', '年份', '进度'])

    expect(primaryFacetFor('综艺')?.label).toBe('地区')
    expect(facetsFor('综艺').map((f) => f.label)).toEqual(['类型', '年份'])

    expect(primaryFacetFor('纪录片')).toBeNull()
    expect(facetsFor('纪录片').map((f) => f.label)).toEqual(['地区', '主题', '年份'])

    for (const page of ['精选', '搜索', '直播', '未知']) {
      expect(primaryFacetFor(page)).toBeNull()
      expect(facetsFor(page)).toEqual([])
    }
  })

  it('优先消费 canonical 元数据并支持多标签与兜底其他', () => {
    const [region, year] = facetsFor('电影', 2026)
    const hkUsa = [
      film({
        area: '未知',
        canonical: canonical({ regions: ['中国香港', '美国'], year: 2024, genres: ['悬疑', '犯罪'] }),
      }),
    ]
    const brazil = [
      film({
        canonical: canonical({ regions: ['巴西'], year: 1995, genres: ['实验片'] }),
      }),
    ]
    const noArea = [film({ area: '' })]

    expect(region.matches(hkUsa, '中国香港', hkUsa[0].canonical)).toBe(true)
    expect(region.matches(hkUsa, '美国', hkUsa[0].canonical)).toBe(true)
    expect(region.matches(hkUsa, '其他', hkUsa[0].canonical)).toBe(false)
    expect(region.matches(brazil, '其他', brazil[0].canonical)).toBe(true)
    expect(region.matches(noArea, '其他')).toBe(true)

    expect(year.matches(hkUsa, '2024', hkUsa[0].canonical)).toBe(true)
    expect(year.matches(brazil, '90年代', brazil[0].canonical)).toBe(true)
    expect(year.matches(brazil, '2024', brazil[0].canonical)).toBe(false)
  })

  it('无 canonical 时仍能正确归一地区别名、精确标签与连载进度，不从上映日猜年份', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-05-01T00:00:00Z'))

    const [movieRegion, movieYear] = facetsFor('电影', 2026)
    const copro = [film({ area: '中国大陆 / 香港、台湾', year: '2025', releaseDate: '2026-01-28' })]
    const missingYear = [film({ releaseDate: '2026-01-28' })]
    expect(movieRegion.matches(copro, '内地')).toBe(true)
    expect(movieRegion.matches(copro, '中国香港')).toBe(true)
    expect(movieRegion.matches(copro, '中国台湾')).toBe(true)
    expect(movieYear.matches(copro, '2025')).toBe(true)
    expect(movieYear.matches(copro, '2026')).toBe(false)
    expect(movieYear.matches(missingYear, '2026')).toBe(false)

    const [topic, , progress] = facetsFor('电视剧', 2026)
    const group = [
      film({ tags: '国产剧，悬疑 / 犯罪', note: '更新至第05集' }),
      film({ tags: '爱情|悬疑', note: '第24集完结' }),
    ]
    expect(topic.matches(group, '爱情')).toBe(true)
    expect(topic.matches(group, '悬疑')).toBe(true)
    expect(topic.matches([film({ tags: '悬疑短片' })], '悬疑')).toBe(false)
    expect(progress.matches(group, '已完结')).toBe(true)
    expect(progress.matches(group, '连载中')).toBe(true)
    expect(progress.matches([film({ note: '第12集' })], '连载中')).toBe(false)
  })

  it('年份档位覆盖近 11 个单年、五年区间及年代档位', () => {
    const bands = yearBands(2026)
    expect(bands.map((b) => b.label)).toEqual([
      '2026',
      '2025',
      '2024',
      '2023',
      '2022',
      '2021',
      '2020',
      '2019',
      '2018',
      '2017',
      '2016',
      '2011–2015',
      '2006–2010',
      '2001–2005',
      '2000',
      '90年代',
      '80年代',
      '80年代前',
    ])
    const [, year] = facetsFor('电影', 2026)
    expect(year.matches([film({ year: '2013' })], '2011–2015')).toBe(true)
    expect(year.matches([film({ year: '1979' })], '80年代前')).toBe(true)
    expect(year.matches([film({ year: '0000' })], '80年代前')).toBe(false)
  })

  it('短剧形态区分真实分集与明确合集并支持按形态裁切线路', () => {
    const line = (...names: string[]) => ({
      name: '高清',
      episodes: names.map((name, i) => ({ name, url: 'https://v.test/' + i + '.m3u8' })),
    })
    const serial = film({ lines: [line('1', '2')], note: '全集完结', year: '2025' })
    const whole = film({ lines: [line('正片')], note: '全集完结' })
    const plain = film({ lines: [line('正片')], note: '已完结' })
    const mixed = [serial, whole]
    const [format, year] = facetsFor('短剧', 2026)
    expect(format.label).toBe('形态')
    expect(format.options).toEqual(['分集', '合集'])
    expect(year.label).toBe('年份')
    expect(format.matches(mixed, '合集')).toBe(true)
    expect(format.matches([plain], '合集')).toBe(false)
    expect(format.matches([serial], '分集')).toBe(true)
    expect(dramaSources(mixed, '合集')).toEqual([whole])
    expect(isCollection(plain, line('全剧合集'))).toBe(true)
    expect(isCollection(plain, line('合全集'))).toBe(true)
    expect(isCollection(plain, line('合成版'))).toBe(true)
    expect(isCollection(plain, line('短剧合集'))).toBe(true)
    expect(isCollection(plain, line('名门弃女-合成版'))).toBe(true)
    expect(isCollection(film({ note: '更新全集' }), line('正片'))).toBe(true)
    expect(isCollection(film({ note: '更新至全集' }), line('正片'))).toBe(true)
    expect(isCollection(film({ note: '全84集（合全集）' }), line('正片'))).toBe(true)
    expect(isCollection(film({ note: '全80集(合集)' }), line('正片'))).toBe(true)
    expect(isCollection(plain, line('完整版'))).toBe(false)
    expect(isCollection(film({ note: '全24集' }), line('第01集'))).toBe(false)
    expect(isCollection(plain, line('花絮合集'))).toBe(false)
    expect(isCollection(plain, line('预告-合成版'))).toBe(false)
    expect(isCollection(plain, line())).toBe(false)
  })

  it('支持父大类兜底的本地主分类匹配与搜索专业分类 Tab 归属', () => {
    const animeMovie = film({
      title: '千与千寻',
      canonical: canonical({
        primaryKind: 'movie',
        secondaryKinds: ['anime'],
        genres: ['动画', '奇幻'],
        regions: ['日本'],
        year: 2001,
      }),
    })
    const sports = film({
      title: 'NBA 常规赛',
      canonical: canonical({ contentClass: 'sports', primaryKind: 'other' }),
    })
    const recap = film({
      title: '三分钟看完功夫',
      canonical: canonical({ contentClass: 'recap', primaryKind: 'movie' }),
    })
    const promo = film({
      title: '功夫 先导预告',
      canonical: canonical({ contentClass: 'promo', primaryKind: 'movie' }),
    })

    expect(matchesPrimaryCategory('电影', [animeMovie], '动画', animeMovie.canonical)).toBe(true)
    expect(matchesPrimaryCategory('电影', [animeMovie], '奇幻', animeMovie.canonical)).toBe(true)
    expect(matchesPrimaryCategory('电影', [animeMovie], '其他', animeMovie.canonical)).toBe(false)

    expect(SEARCH_TABS).toEqual([
      '全部',
      '电影',
      '电视剧',
      '短剧',
      '动漫',
      '综艺',
      '纪录片',
      '体育',
      '解说/预告',
      '其他',
    ])
    expect(matchesSearchTab('电影', [animeMovie], animeMovie.canonical)).toBe(true)
    expect(matchesSearchTab('动漫', [animeMovie], animeMovie.canonical)).toBe(true)
    expect(matchesSearchTab('体育', [sports], sports.canonical)).toBe(true)
    expect(matchesSearchTab('电影', [sports], sports.canonical)).toBe(false)
    expect(matchesSearchTab('解说/预告', [recap], recap.canonical)).toBe(true)
    expect(matchesSearchTab('解说/预告', [promo], promo.canonical)).toBe(true)
    expect(matchesSearchTab('电影', [recap], recap.canonical)).toBe(false)

    expect(matchesSearchRegion([animeMovie], '日本', animeMovie.canonical)).toBe(true)
    expect(matchesSearchRegion([animeMovie], '美国', animeMovie.canonical)).toBe(false)
    expect(matchesSearchYear([animeMovie], '2001–2005', animeMovie.canonical, 2026)).toBe(true)
  })
})
