import { multiQualityFilm } from './fixtures/films'
import { describe, expect, it } from 'vitest'
import { catalogOrder, channelRequests } from '../packages/core/src/channel'
import { categoriesFor } from '../packages/core/src/categories'
import type { Film, Source } from '../packages/core/src/model'
import { defaultSources, toSource } from '../packages/core/src/sources'

const catalogSources = defaultSources.map(toSource)

function cms(name: string, categories?: Source['categories']): Source {
  return { kind: 'cms', name, url: 'https://' + name + '.example.org/', categories }
}

describe('片单排序', () => {
  function film(key: string, site: string, hits?: number): Film {
    return { ...multiQualityFilm, key, source: cms(site), hits }
  }

  function sorted(groups: Film[][], label = '最热') {
    const { compare } = catalogOrder(groups)
    return [...groups].sort((a, b) => compare(a, b, label)).map(([f]) => f.key)
  }

  it('按源内名次比较，跨源冠军并列，重复点击量不挤占名次且保留原序', () => {
    const groups = [
      [film('大站第二', 'a', 9000)],
      [film('小站第一', 'b', 30)],
      [film('小站第二甲', 'b', 18)],
      [film('大站第一', 'a', 10000)],
      [film('小站第二乙', 'b', 18)],
      [film('小站第三', 'b', 9)],
    ]
    expect(sorted(groups)).toEqual([
      '小站第一',
      '大站第一',
      '小站第二甲',
      '小站第二乙',
      '大站第二',
      '小站第三',
    ])
    const order = catalogOrder(groups)
    expect(order.compare(groups[1], groups[3], '最热')).toBe(0)
    expect(order.compare(groups[2], groups[4], '最热')).toBe(0)
  })

  it('合并片单取各条线路中最高的源内排名', () => {
    const groups = [
      [film('普通', 'a', 70)],
      [film('合并', 'a', 1), film('另一来源', 'b', 9)],
      [film('头名', 'a', 90)],
      [film('其他', 'b', 4)],
    ]
    expect(sorted(groups)).toEqual(['合并', '头名', '普通', '其他'])
  })

  it('单样本和全同值片源排在可排名来源之后、缺失数据之前', () => {
    const groups = [
      [film('无数据', 'a')],
      [film('单条', 'b', 9999)],
      [film('相同一', 'c', 123)],
      [film('最低', 'a', 1)],
      [film('相同二', 'c', 123)],
      [film('最高', 'a', 2)],
    ]
    expect(sorted(groups)).toEqual(['最高', '最低', '单条', '相同一', '相同二', '无数据'])
    expect(sorted(groups.slice(0, 3))).toEqual(['单条', '相同一', '无数据'])
  })

  it('无效点击量不产生最热选项，更新时间与评分仍按组内最大值排序', () => {
    const groups = [
      [
        { ...film('甲', 'a', 0), rating: 6, updated: '2026-01-01 00:00:00' },
        { ...film('甲二', 'b', NaN), rating: 9 },
      ],
      [
        { ...film('乙', 'a', -1), rating: 7 },
        { ...film('乙二', 'b', Infinity), updated: '2026-07-01 00:00:00' },
      ],
      [film('丙', 'a', 0.5)],
    ]
    expect(catalogOrder(groups).options).toEqual(['最新', '高分好评'])
    expect(sorted(groups, '最新')).toEqual(['乙', '甲', '丙'])
    expect(sorted(groups, '高分好评')).toEqual(['甲', '乙', '丙'])
  })
})

describe('频道请求分配', () => {
  it('搜索保留所有启用的片源，直播只读直播列表，不传分类', () => {
    const enabled = [...catalogSources, cms('custom')]
    expect(channelRequests('搜索', enabled, '全部')).toEqual(enabled.map((source) => ({ source })))
    expect(channelRequests('直播', enabled, '卫视')).toEqual(
      enabled.filter((source) => source.kind === 'm3u').map((source) => ({ source })),
    )
  })

  it('跨频道选择和无可用映射时不发起请求', () => {
    expect(channelRequests('动漫', catalogSources, '动画短片')).toEqual([])
    expect(channelRequests('电视剧', catalogSources, '动作')).toEqual([])
    expect(channelRequests('电影', [cms('custom')], '全部')).toEqual([])
    expect(channelRequests('电影', [], '剧情')).toEqual([])
  })

  it('具体分类向每个有有效映射的点播站发起一次请求', () => {
    const first = cms('first', { 动作: 6 })
    const second = cms('second', { 动作: 9 })
    const enabled = [first, cms('unknown'), cms('zero', { 动作: 0 }), cms('other', { 科幻: 1 }), second]
    expect(channelRequests('电影', enabled, '动作')).toEqual([
      { source: first, category: '动作' },
      { source: second, category: '动作' },
    ])
  })

  it.each(['电视剧', '电影', '短剧', '动漫', '综艺'])('%s 全部覆盖每个子类一次并分散到不同站点', (page) => {
    const requests = channelRequests(page, catalogSources, '全部')
    const expected = categoriesFor(page)
    expect(requests.slice(0, expected.length).map((r) => r.category)).toEqual(expected)
    expect(requests.length).toBeLessThanOrEqual(10)
    expect(new Set(requests.map((r) => r.source.url)).size).toBe(requests.length)
    for (const { source, category } of requests) {
      expect(category && source.categories?.[category]).toBeGreaterThan(0)
    }
  })

  it('短剧全部同时纳入通用短剧片源，且仅启用通用源时仍可正常拉流和兜底', () => {
    const enabledDefaults = defaultSources.filter((s) => s.enabled).map(toSource)
    const allRequests = channelRequests('短剧', enabledDefaults, '全部')
    expect(allRequests.length).toBe(10)
    expect(allRequests.some((r) => r.category === '短剧')).toBe(true)
    expect(allRequests.some((r) => r.source.name === '如意资源' && r.category === '短剧')).toBe(true)

    const generalOnly = [cms('ruyi', { 短剧: 46 }), cms('ffzy', { 短剧: 36 })]
    expect(channelRequests('短剧', generalOnly, '全部')).toEqual([
      { source: generalOnly[0], category: '短剧' },
      { source: generalOnly[1], category: '短剧' },
    ])
    const fallback = channelRequests('短剧', generalOnly, '反转爽剧')
    expect(fallback).toHaveLength(2)
    expect(fallback[0]).toMatchObject({ source: generalOnly[0], categoryId: 46, fallbackParent: true })
  })

  it('保留稀缺分类的唯一片源，并按频道顺序返回', () => {
    const both = cms('both', { 国产剧: 1, 港剧: 2 })
    const only = cms('only', { 国产剧: 13 })
    expect(channelRequests('电视剧', [both, only], '全部')).toEqual([
      { source: only, category: '国产剧' },
      { source: both, category: '港剧' },
    ])
  })

  it('只有一两家片源时仍覆盖全部可用分类并均衡分配', () => {
    const enabled = [
      catalogSources.find((s) => s.name === '魔都资源')!,
      catalogSources.find((s) => s.name === '360 资源')!,
    ]
    const categories = categoriesFor('电影')
    const requests = channelRequests('电影', enabled, '全部')
    expect(requests.map((r) => r.category)).toEqual(categories)
    expect(requests.filter((r) => r.source === enabled[0])).toHaveLength(Math.ceil(categories.length / 2))
    expect(channelRequests('电影', [enabled[1]], '全部')).toEqual(
      categories.map((category) => ({ source: enabled[1], category })),
    )
  })

  it('直达优先：≥ 2 源有直达 ID 时仅请求直达源；< 2 源时最多对 3 个父大类源做 ≤ 2 页有界兜底', () => {
    const directA = cms('directA', { 悬疑: 21 })
    const directB = cms('directB', { 悬疑: 24 })
    const parent1 = cms('parent1')
    const parent2 = cms('parent2')
    const parent3 = cms('parent3')
    const parent4 = cms('parent4')
    const taxonomies = new Map(
      [parent1, parent2, parent3, parent4].map((s, idx) => [
        s.url,
        {
          url: s.url,
          probedAt: 1700000000,
          categories: {},
          parents: { 电影: 1 },
          childrenByParent: { '1': [6, 7, 8 + idx] },
        },
      ]),
    )

    expect(
      channelRequests('电影', [directA, directB, parent1, parent2], '悬疑', taxonomies),
    ).toEqual([
      { source: directA, category: '悬疑' },
      { source: directB, category: '悬疑' },
    ])

    const withFallback = channelRequests(
      '电影',
      [directA, parent1, parent2, parent3, parent4],
      '悬疑',
      taxonomies,
    )
    expect(withFallback).toHaveLength(4)
    expect(withFallback[0]).toEqual({ source: directA, category: '悬疑' })
    for (const req of withFallback.slice(1)) {
      expect(req.categoryId).toBe(1)
      expect(req.fallbackParent).toBe(true)
      expect(req.maxPages).toBe(2)
      expect(req.allowedCategories?.length).toBe(3)
    }
  })

  it('全部与细分频道对同一分类的每个有效 ID 分别发起请求', () => {
    const custom = cms('custom-cms')
    const taxonomies = {
      [custom.url]: {
        url: custom.url,
        probedAt: 1700000000,
        categories: { 悬疑: [31, 0, 41, 31, -2, 2.5], 剧情: [11] },
        parents: { 电影: 1 },
        childrenByParent: { '1': [11, 31, 41] },
      },
    }
    expect(channelRequests('电影', [custom], '悬疑', taxonomies)).toEqual([
      { source: custom, category: '悬疑', categoryId: 31 },
      { source: custom, category: '悬疑', categoryId: 41 },
    ])
    expect(channelRequests('电影', [custom], '全部', taxonomies)).toEqual([
      { source: custom, category: '剧情', categoryId: 11 },
      { source: custom, category: '悬疑', categoryId: 31 },
      { source: custom, category: '悬疑', categoryId: 41 },
    ])
  })

  it('同源多个直达分类仍算一家，父类请求保留子类白名单', () => {
    const direct = cms('direct')
    const parent = cms('parent')
    const common = { probedAt: 1, parents: { 电影: 1 }, childrenByParent: { '1': [5, 9] } }
    const requests = channelRequests('电影', [direct, parent], '悬疑', {
      [direct.url]: { ...common, url: direct.url, categories: { 悬疑: [31, 41] } },
      [parent.url]: { ...common, url: parent.url, categories: {} },
    })
    expect(requests.map((r) => r.categoryId)).toEqual([31, 41, 1])
    expect(requests[2]).toMatchObject({
      source: parent,
      allowedCategories: [5, 9],
      fallbackParent: true,
      maxPages: 2,
    })
  })
})
