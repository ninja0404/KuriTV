import { multiQualityFilm, singleQualityFilm } from './fixtures/films'
import { describe, expect, it, vi } from 'vitest'
import {
  defaultSources,
  external,
  savedFilm,
  toSource,
  type Film,
  type ManagedSource,
} from '@kuritv/core'
import {
  backupPayloadSchema,
  canonicalMetaSchema,
  catalogGroupSchema,
  entrySchema,
  episodeSchema,
  filmSchema,
  lineSchema,
  managedSourceSchema,
  networkAccessSchema,
  prefsSchema,
  sourceSchema,
  sourceTaxonomySchema,
  type BackupDataShape,
} from '@kuritv/core/schemas'
import { parseBackup, serializeBackup } from '../packages/ui-web/src/library/backup'

const firstCms = toSource(defaultSources.find((s) => s.kind === 'cms')!)
const secondCms = toSource(defaultSources.find((s) => s.kind === 'cms' && s.url !== firstCms.url)!)
const sampleSources: ManagedSource[] = [
  {
    name: '直连点播',
    url: 'https://direct.example.org/api.php/provide/vod/',
    kind: 'cms',
    access: 'direct',
    enabled: true,
    categories: { 国产剧: 13 },
  },
  {
    name: '代理直播列表',
    url: 'https://proxy.example.org/list.m3u',
    kind: 'm3u',
    access: 'proxy',
    enabled: false,
  },
  {
    name: '互联网档案馆',
    url: 'https://archive.org/advancedsearch.php',
    kind: 'archive',
    access: 'proxy',
    enabled: false,
  },
  {
    name: 'NASA 影像库',
    url: 'https://images-api.nasa.gov/search',
    kind: 'nasa',
    access: 'direct',
    enabled: true,
  },
]
const local = external('本机视频', [{ name: '视频', url: 'local:abc/media' }], 'file')
const temporary = external('网页选取', [{ name: '视频', url: 'blob:https://app.example.org/123' }], 'file')
const remote = external('网络直链', [{ name: '正片', url: 'https://example.org/movie.mp4' }], 'link')
const show: Film = {
  ...remote,
  key: '100',
  source: firstCms,
  alternatives: [{ ...remote, key: '200', source: secondCms }],
}
const progress = (film: Film) => ({ film, line: 0, ep: 0, time: 25, duration: 90 })
const data: BackupDataShape = {
  prefs: { speed: 1.25, autoNext: false, remember: true, rememberSearch: true, resume: true, volume: 0 },
  history: [progress(show), progress(multiQualityFilm)],
  favorites: [remote, singleQualityFilm, { ...show, lines: [] }],
  sources: sampleSources,
}
const saved = { ...data, version: 2, exportedAt: '2026-01-02T03:04:05.000Z' }
const read = (patch: object) => parseBackup(JSON.stringify({ ...saved, ...patch }))

describe('跨端配置备份', () => {
  it('核心和资料库入口不加载 Zod，备份模块才初始化校验器', async () => {
    vi.resetModules()
    const load = vi.fn(() => vi.importActual<typeof import('zod')>('zod'))
    vi.doMock('zod', load)
    try {
      const core = await import('@kuritv/core')
      await import('../packages/ui-web/src/library/useLibrary')
      expect(load).not.toHaveBeenCalled()
      expect(core).not.toHaveProperty('backupPayloadSchema')
      await import('../packages/ui-web/src/library/backup')
      expect(load).toHaveBeenCalledTimes(1)
    } finally {
      vi.doUnmock('zod')
      vi.resetModules()
    }
  })

  it('移除内置片单后，个人记录中的短片仍能随其他影片一起备份和恢复', () => {
    const film: Film = {
      ...multiQualityFilm,
      source: { kind: 'studio', name: '工作室', url: '' },
      image: '/art/orbit.webp',
    }
    const backup = { ...data, history: [...data.history, progress(film)], favorites: [...data.favorites, film] }
    expect(parseBackup(serializeBackup(backup))).toEqual(backup)
  })

  it('直接回读刚收藏和看过的多源影片，无需刷新或先做 JSON 转换', () => {
    const a = { ...remote, key: '1', source: firstCms }
    const b = { ...remote, key: '2', source: secondCms }
    const film = savedFilm(a, [a, b])
    const backup = { ...data, favorites: [film], history: [progress(film)] }
    const restored = parseBackup(serializeBackup(backup))
    expect(restored.favorites[0].alternatives).toEqual([b])
    expect(restored.history[0].film.alternatives).toEqual([b])
  })

  it('第 2 版保留统一片源配置、网络访问标记、公开档案库与备选源', () => {
    const json = serializeBackup(data)
    expect(JSON.parse(json).version).toBe(2)
    expect(parseBackup(json)).toEqual(data)
    expect(read({})).toEqual(data)
    expect(read({ sources: [] }).sources).toEqual([])
  })

  it('保留影片和备选源的完整上映日，拒绝无效日期', () => {
    const alternate = { ...remote, releaseDate: '2024-02-29' }
    const film = { ...show, releaseDate: '2024-03-08', alternatives: [alternate] }
    const dated = { ...data, history: [progress(film)], favorites: [film] }
    expect(parseBackup(serializeBackup(dated))).toEqual(dated)
    for (const releaseDate of [
      '2023-02-29',
      '2024-04-31',
      '0000-01-01',
      '2025-3-8',
      '2024-03-08T00:00Z',
      null,
    ])
      expect(() => read({ favorites: [{ ...show, alternatives: [{ ...alternate, releaseDate }] }] })).toThrow(
        '备份文件格式无效',
      )
  })

  it('导出时移除设备引用和本地备选，不修改原始数据', () => {
    const mixed = { ...show, alternatives: [local, temporary, remote] }
    const json = serializeBackup({
      ...data,
      history: [progress(local), progress(mixed)],
      favorites: [mixed, temporary],
    })
    expect(json).not.toMatch(/local:|blob:|本机视频|网页选取/)
    const restored = parseBackup(json)
    expect(restored.history[0].film.alternatives).toEqual([remote])
    expect(restored.favorites).toHaveLength(1)
    expect(mixed.alternatives).toHaveLength(3)
  })

  it('旧备份中的设备引用不会覆盖目标设备的本地记录', () => {
    const incoming = JSON.stringify({
      ...saved,
      history: [progress(temporary), progress(remote)],
      favorites: [local, remote],
    })
    const current = { history: [progress(local)], favorites: [temporary] }
    const result = parseBackup(incoming, current)
    expect(result.history).toEqual([progress(remote), progress(local)])
    expect(result.favorites).toEqual([remote, temporary])
    expect(current.history).toEqual([progress(local)])
  })

  it('先验证全部记录，再按 90 条上限保留本机记录', () => {
    const many = Array.from({ length: 95 }, (_, i) => progress({ ...remote, key: String(i) }))
    const imported = parseBackup(JSON.stringify({ ...saved, history: many }), {
      history: [progress(local)],
      favorites: [],
    })
    expect(imported.history).toHaveLength(90)
    expect(imported.history.at(-1)?.film).toEqual(local)
    expect(() => read({ history: [...many, { ...progress(show), ep: -1 }] })).toThrow()
  })

  it('拒绝非 JSON、旧 v1 版本、旧字段、残缺对象和不可用的偏好值', () => {
    for (const text of ['{', 'null', '[]', '{}', '{"version":1}', '{"version":2}', JSON.stringify(data)])
      expect(() => parseBackup(text)).toThrow()
    expect(() =>
      parseBackup(
        JSON.stringify({
          version: 1,
          exportedAt: '2026-01-02T03:04:05.000Z',
          prefs: data.prefs,
          history: [],
          favorites: [],
          customSources: [],
          disabledSources: [],
        }),
      ),
    ).toThrow('不支持此备份版本')
    for (const patch of [
      { version: '2' },
      { version: 1 },
      { version: 3 },
      { exportedAt: '昨天' },
      { prefs: [] },
      { history: undefined },
      { favorites: null },
      { sources: {} },
      { customSources: [] },
      { disabledSources: [] },
      { prefs: { ...data.prefs, speed: 9 } },
      { prefs: { ...data.prefs, volume: -1 } },
      { prefs: { ...data.prefs, autoNext: 'yes' } },
      { prefs: { ...data.prefs, rememberSearch: 0 } },
      { prefs: { ...data.prefs, autoCheckUpdates: 'yes' } },
      { prefs: { ...data.prefs, autoDownloadUpdates: 1 } },
      { prefs: { ...data.prefs, skippedUpdateVersion: '   ' } },
    ])
      expect(() => read(patch)).toThrow()
  })

  it('拒绝非法线路、越界集数、错误进度与损坏的备选源，不部分导入', () => {
    const original = JSON.stringify(data)
    for (const patch of [
      { line: -1 },
      { line: 1 },
      { ep: 0.5 },
      { ep: 1 },
      { time: -1 },
      { time: 91 },
      { duration: '90' },
      { film: { ...remote, lines: [] } },
      { film: { ...show, lines: [{ name: '高清', episodes: [] }] } },
      { film: { ...show, alternatives: [{ ...remote, source: null }] } },
      { film: { ...show, alternatives: [show] } },
    ])
      expect(() => read({ history: [progress(remote), { ...progress(show), ...patch }] })).toThrow()
    expect(JSON.stringify(data)).toBe(original)
  })

  it('拒绝旧 custom 字段、泄漏进 Film.source 的 enabled、本地源 access 及额外执行配置', () => {
    for (const item of [
      { ...remote, lines: [] },
      { ...multiQualityFilm, image: '/art/../private' },
      { ...show, image: 'blob:https://host/picture' },
      { ...show, alternatives: [{ ...remote, lines: local.lines }] },
      { ...show, source: { ...show.source, categories: { 国产剧: '1' } } },
      { ...show, source: { ...show.source, script: 'plugin' } },
      { ...show, source: { ...show.source, custom: true } },
      { ...show, source: { ...show.source, enabled: true } },
      { ...remote, source: { ...remote.source, access: 'proxy' } },
    ])
      expect(() => read({ favorites: [item] })).toThrow()
    expect(() => read({ prefs: { ...data.prefs, ['__proto__']: {} } })).toThrow()
    expect(() => serializeBackup({ ...data, prefs: { ...data.prefs, speed: Infinity } })).toThrow()
  })

  it('校验统一片源地址、类型、去重与网络访问枚举，拒绝伪装成远程影片的设备地址', () => {
    const item = sampleSources[1]
    for (const url of [
      'file:///tmp/a',
      'javascript:alert(1)',
      'local:id/media',
      'blob:id',
      'https://u:p@example.org',
      'bad',
    ]) {
      expect(() => read({ sources: [{ ...item, url }] })).toThrow()
      expect(() => read({ favorites: [external('标题', [{ name: '片段', url }], 'link')] })).toThrow()
    }
    expect(() => read({ sources: [item, item] })).toThrow()
    expect(() => read({ sources: [item, { ...item, url: 'https://PROXY.EXAMPLE.ORG/list.m3u#dup' }] })).toThrow()
    expect(() => read({ sources: [{ ...item, kind: 'file' }] })).toThrow()
    expect(() => read({ sources: [{ ...item, categories: { 国产剧: 1 } }] })).toThrow()
    expect(() => read({ sources: [{ ...sampleSources[0], categories: { 国产剧: -1 } }] })).toThrow()
    expect(() => read({ sources: [{ ...item, access: 'vpn' }] })).toThrow()
    expect(() => read({ sources: [{ ...item, custom: true }] })).toThrow()
    expect(() => read({ sources: [{ name: item.name, kind: item.kind, url: item.url }] })).toThrow()
  })

  it('保留精确的中文错误文案并对外导出 Zod v4 共享 Schema', () => {
    expect(() => parseBackup('{')).toThrow('备份文件不是有效的 JSON')
    expect(() => parseBackup('{}')).toThrow('不支持此备份版本')
    expect(() => parseBackup(JSON.stringify({ version: 1 }))).toThrow('不支持此备份版本')
    expect(() => parseBackup(JSON.stringify({ version: 3 }))).toThrow('不支持此备份版本')
    expect(() => parseBackup(JSON.stringify({ version: 2, history: [{}] }))).toThrow('备份文件格式无效')
    expect(() => serializeBackup({ ...data, prefs: { ...data.prefs, speed: 99 } })).toThrow(
      '当前配置或观看记录格式无效，无法导出',
    )

    expect(episodeSchema.safeParse({ name: '第01集', url: 'https://example.org/1.m3u8' }).success).toBe(true)
    expect(lineSchema.safeParse({ name: '高清', episodes: [] }).success).toBe(false)
    expect(networkAccessSchema.safeParse('direct').success).toBe(true)
    expect(networkAccessSchema.safeParse('proxy').success).toBe(true)
    expect(networkAccessSchema.safeParse('other').success).toBe(false)
    expect(sourceSchema.safeParse(firstCms).success).toBe(true)
    expect(sourceSchema.safeParse({ ...firstCms, custom: true }).success).toBe(false)
    expect(managedSourceSchema.safeParse(sampleSources[0]).success).toBe(true)
    expect(managedSourceSchema.safeParse(sampleSources[2]).success).toBe(true)
    expect(managedSourceSchema.safeParse({ ...sampleSources[0], custom: true }).success).toBe(false)
    expect(filmSchema.safeParse(show).success).toBe(true)
    expect(entrySchema.safeParse(progress(show)).success).toBe(true)
    expect(prefsSchema.safeParse(data.prefs).success).toBe(true)
    expect(
      prefsSchema.safeParse({
        ...data.prefs,
        autoCheckUpdates: false,
        autoDownloadUpdates: true,
        skippedUpdateVersion: '0.3.0',
      }).success,
    ).toBe(true)
    expect(backupPayloadSchema.safeParse(saved).success).toBe(true)
    expect(canonicalMetaSchema.safeParse(multiQualityFilm.canonical).success).toBe(true)
    expect(
      catalogGroupSchema.safeParse({
        id: 'douban:1291543',
        canonical: multiQualityFilm.canonical,
        independentSources: 1,
        score: 1500,
        members: [multiQualityFilm],
      }).success,
    ).toBe(true)
    expect(
      sourceTaxonomySchema.safeParse({
        url: 'https://example.org/api',
        probedAt: 1700000000,
        categories: { 悬疑: [21] },
        parents: { 电影: 1 },
        childrenByParent: { '1': [6, 21] },
      }).success,
    ).toBe(true)
  })
})
