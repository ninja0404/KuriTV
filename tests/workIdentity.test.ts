import { fixtureGroups } from './fixtures/catalog'
import { describe, expect, it } from 'vitest'
import {
  downloadTarget,
  episodeQueue,
  groupId,
  mergeCatalogGroups,
  sameWork,
  savedFilm,
  type Film,
} from '@kuritv/core'

function drama(key: string, cast: string, douban?: string): Film {
  return {
    key,
    cast,
    douban,
    title: '闪婚后',
    year: '2025',
    genre: '反转爽剧',
    canonical: {
      contentClass: 'feature',
      primaryKind: 'short_drama',
      secondaryKinds: [],
      year: 2025,
      confidence: 'high',
      normTitle: '闪婚后',
      genres: [],
      regions: [],
    },
    summary: '',
    image: '',
    note: '全2集',
    source: { kind: 'cms', name: key, url: 'https://' + key + '.test/api' },
    lines: [
      {
        name: '高清',
        episodes: [1, 2].map((i) => ({
          name: '第' + i + '集',
          url: 'https://' + key + '.test/' + i + '.mp4',
        })),
      },
    ],
  }
}

describe('跨页面作品身份', () => {
  const a = drama('a', '演员甲,演员乙')
  const b = drama('b', '演员丙,演员丁')
  it('同名同年不同演员的短剧不合并、不串集，演员顺序不同仍是同一部', () => {
    const mirror = drama('mirror', '演员乙、演员甲')
    const groups = fixtureGroups([a, b, mirror])
    expect(groups).toHaveLength(2)
    expect(new Set(groups.map((g) => g.id)).size).toBe(2)
    expect(groupId(a)).toBe(groupId(mirror))
    expect(groupId(a)).not.toBe(groupId(b))
    expect(episodeQueue(groups[0].members)[0].routes.map((r) => r.film.key)).toEqual(['a', 'mirror'])
    expect(mergeCatalogGroups(fixtureGroups([a]), fixtureGroups([b]))).toHaveLength(2)
  })
  it('独立条目缺少分类时仍区分短剧演员，服务端分类优先于原始标签', () => {
    const first = { ...a, canonical: undefined }
    const second = { ...b, canonical: undefined }
    expect(sameWork(first, second)).toBe(false)
    expect(groupId(first)).not.toBe(groupId(second))
    expect(groupId({ ...a, genre: '电影' })).toBe(groupId(a))
  })
  it('同名异号不会共用收藏、进度和下载组，同号别名不会分组', () => {
    const first = { ...a, douban: '30294581' }
    const second = { ...b, douban: '36166112' }
    const alias = { ...first, key: 'alias', title: '另一片名' }
    expect(sameWork(first, second)).toBe(false)
    expect(groupId(first)).not.toBe(groupId(second))
    expect(downloadTarget(first).groupKey).not.toBe(downloadTarget(second).groupKey)
    expect(groupId(first)).toBe(groupId(alias))
    expect(groupId(first)).not.toBe(groupId({ ...first, canonical: undefined, genre: '剧情片' }))
    expect(groupId({ ...first, canonical: undefined, genre: '喜剧' })).toBe(
      groupId({ ...first, canonical: undefined, genre: '喜剧片' }),
    )
  })
  it('无编号首个来源不能把不同豆瓣条目串起来，换线与保存仍共用组标识', () => {
    const first = drama('b', a.cast!, '30294581')
    const second = drama('c', a.cast!, '36166112')
    const groups = fixtureGroups([{ ...a, workId: groupId(first) }, first, second])
    expect(groups).toHaveLength(2)
    expect(groups[0].members.map(groupId)).toEqual([groupId(first), groupId(first)])
    expect(groupId(savedFilm(groups[0].members[0], groups[0].members))).toBe(groups[0].id)
  })
  it('跨页保留已有地区、类型、独立来源计数，防止冲突年代串组', () => {
    const f = {
      ...a,
      canonical: { ...a.canonical!, regions: ['内地'], genres: ['悬疑'] },
      douban: '30294581',
    }
    const page1 = fixtureGroups([f])
    const page2 = fixtureGroups([
      {
        ...f,
        key: 'd',
        source: b.source,
        canonical: { ...a.canonical!, regions: ['美国'], genres: ['爱情'] },
      },
    ])
    const [result] = mergeCatalogGroups(page1, page2)
    expect(result.independentSources).toBe(2)
    expect(result.canonical.genres).toEqual(['悬疑', '爱情'])
    expect(result.canonical.regions).toEqual(['内地', '美国'])
    const other = fixtureGroups([{ ...f, key: 'e', canonical: { ...a.canonical!, year: 2000 } }])
    const all = mergeCatalogGroups(page1, other)
    expect(new Set(all.map((g) => g.id)).size).toBe(2)
    expect(mergeCatalogGroups(all, other)).toHaveLength(2)
  })
  it('单页只含一部与单页已消歧的同编号作品，按任意顺序加载都只保留一份', () => {
    const first = { ...a, douban: '30294581' }
    const second = { ...b, canonical: { ...a.canonical!, year: 2010 }, douban: first.douban }
    const one = fixtureGroups([first])
    const both = fixtureGroups([first, second])
    for (const groups of [mergeCatalogGroups(one, both), mergeCatalogGroups(both, one)]) {
      expect(groups.map((g) => g.id)).toEqual(both.map((g) => g.id))
      for (const g of groups) expect(g.members.map(groupId)).toEqual([g.id])
    }
    const third = fixtureGroups([{ ...first, key: 'e', canonical: { ...a.canonical!, year: 2000 } }])
    const three = mergeCatalogGroups(both, third)
    expect(three).toHaveLength(3)
    expect(mergeCatalogGroups(three, one)).toHaveLength(3)
  })
  it('错误复用的豆瓣号不能让名称和演职员都不同的作品合并', () => {
    const first = { ...a, douban: '30294581' }
    const second = {
      ...b,
      title: '另一部短剧',
      canonical: { ...b.canonical!, normTitle: '另一部短剧' },
      douban: first.douban,
    }
    expect(sameWork(first, second)).toBe(false)
    expect(fixtureGroups([first, second])).toHaveLength(2)
    expect(sameWork(first, { ...second, subTitle: first.title })).toBe(true)
  })
  it('缺少演员的短剧沿用服务端归属，跨批冲突演员仍分开', () => {
    const groups = fixtureGroups([{ ...drama('empty', ''), workId: groupId(a) }, a, b])
    expect(groups).toHaveLength(2)
    expect(groups[0].id).toBe(groupId(a))
  })
})
