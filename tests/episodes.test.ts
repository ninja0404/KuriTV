import { describe, expect, it } from 'vitest'
import { external } from '../packages/core/src/films'
import { episodeQueue, startEpisode } from '../packages/core/src/episodes'
import type { Film } from '../packages/core/src/model'

function show(id: string, names: string[]): Film {
  return {
    ...external(
      '测试剧',
      names.map((name, i) => ({ name, url: 'https://' + id + '.test/' + i })),
      'link',
    ),
    key: id,
    year: '2022',
    genre: '国产剧',
    source: { kind: 'cms', url: 'https://' + id + '.test/api', name: id },
  }
}

describe('跨线路选集', () => {
  const a = show('a', ['第03集完结', '第01集'])
  const b = show('b', ['EP 1', '02', '第 3 话'])
  it('带分集标题的线路与纯编号合并，保留标题和各自线路，分段和特辑仍独立', () => {
    const numbered = show('plain', ['第01集', '第02集'])
    const titled = show('named', ['第2集：海南', '第 1 集: 新疆', '第1集：上', '第2集：花絮'])
    const rows = episodeQueue([numbered, titled])
    expect(rows.map((r) => r.name)).toEqual(['第01集：新疆', '第02集：海南', '第1集：上', '第2集：花絮'])
    expect(rows[1].routes.map((r) => r.ep)).toEqual([1, 0])
    expect(
      startEpisode(episodeQueue([numbered]), { film: titled, line: 0, ep: 0, time: 12, duration: 60 }),
    ).toMatchObject({ film: numbered, ep: 1 })
  })
  it('按真实编号补集，记录各线路原始下标，缺集不借用相邻集', () => {
    const rows = episodeQueue([a, b])
    expect(rows.map((r) => r.name)).toEqual(['第01集', '第02集', '第03集'])
    expect(rows.map((r) => r.routes.map((c) => [c.film.key, c.line, c.ep]))).toEqual([
      [
        ['a', 0, 1],
        ['b', 0, 0],
      ],
      [['b', 0, 1]],
      [
        ['a', 0, 0],
        ['b', 0, 2],
      ],
    ])
    expect(startEpisode(rows)).toMatchObject({ film: a, ep: 1 })
    expect(
      startEpisode(rows, { film: show('c', ['第2集']), line: 0, ep: 0, time: 15, duration: 90 }),
    ).toMatchObject({ film: b, ep: 1 })
  })
  it('信任已通过护栏聚合并入同组的成员（含繁简别名与跨年差），仅拦截合法不同豆瓣 ID 冲突、预告及合集', () => {
    const alias = { ...b, title: '測試劇（别名）', year: '2023' }
    const noYear = { ...show('d2', ['第02集']), year: '' }
    const merged = episodeQueue([a, alias, noYear])
    expect(merged.map((r) => r.name)).toEqual(['第01集', '第02集', '第03集'])
    expect(merged[1].routes.map((r) => r.film.key)).toEqual(['b', 'd2'])

    const rows = episodeQueue([
      { ...a, douban: '1291543' },
      { ...b, douban: '26752088' },
      show('c', ['预告']),
      show('d', ['全集']),
    ])
    expect(rows.map((r) => r.name)).toEqual(['第01集', '第03集'])
    expect(startEpisode(rows, { film: b, line: 0, ep: 1, time: 15, duration: 90 })).toBeUndefined()
  })
  it('忽略假豆瓣 ID，不误把正常同组成员踢出', () => {
    const fake1 = { ...a, douban: '1111111' }
    const fake2 = { ...b, douban: '12345678' }
    const rows = episodeQueue([fake1, fake2])
    expect(rows.map((r) => r.name)).toEqual(['第01集', '第02集', '第03集'])
  })
  it('保留本地文件顺序、非数字标题和同一线路上的重名项目', () => {
    const f = external(
      '本地',
      [
        { name: '2', url: 'local:1' },
        { name: '1', url: 'local:2' },
      ],
      'file',
    )
    expect(episodeQueue([f]).map((e) => e.url)).toEqual(['local:1', 'local:2'])
    const bonus = show('bonus', ['第1集上', '第1集下', '花絮', '花絮'])
    expect(episodeQueue([bonus]).map((e) => e.name)).toEqual(['第1集上', '第1集下', '花絮', '花絮'])
  })
  it('合并多档正片线路，分集和短剧合集仍分别播放', () => {
    const movie = show('a', ['HD中字'])
    movie.lines[0].name = '1080p'
    movie.lines.push({ name: '720P', episodes: [{ name: '正片', url: 'https://a.test/movie-720.mp4' }] })
    expect(episodeQueue([movie])[0].routes.map((r) => r.height)).toEqual([1080, 720])
    expect(episodeQueue([show('c', ['全集']), b]).length).toBe(3)
    expect(episodeQueue([show('c', ['全集']), b], true).map((e) => e.name)).toEqual(['全集'])
  })
  it('空组和无播放地址不生成可选线路', () => {
    const empty = show('empty', ['正片'])
    empty.lines[0].episodes[0].url = ''
    expect(episodeQueue([])).toEqual([])
    expect(episodeQueue([empty])).toEqual([])
    expect(startEpisode([])).toBeUndefined()
  })
  it('首个来源未标豆瓣号时不把两个冲突版本串在一起，旧版本也不能跨片续播', () => {
    const missing = show('unknown', ['第01集'])
    const first = { ...a, douban: '123' }
    const other = { ...b, douban: '456' }
    const rows = episodeQueue([missing, first, other])
    expect(rows.map((item) => item.name)).toEqual(['第01集', '第03集'])
    expect(rows[0].routes.map((r) => r.film.key)).toEqual(['unknown', 'a'])
    const entry = { film: other, line: 0, ep: 0, time: 15, duration: 90 }
    expect(startEpisode(rows, entry)).toBeUndefined()
    expect(startEpisode(rows, { ...entry, film: { ...first, douban: '456' } })).toBeUndefined()
    expect(startEpisode(rows, { ...entry, film: { ...first, year: '2019' } })).toBeUndefined()
    expect(startEpisode(rows, { ...entry, film: first })).toMatchObject({ film: first, ep: 0 })
  })
  it('电影优先正片，保留无标题地址补出的第 1 集，不将预告作为可切换的正片', () => {
    const preview = show('preview', ['预告片'])
    const trailer = show('trailer', ['正片'])
    trailer.lines[0].name = '预告线路'
    const feature = show('movie', ['花絮', 'HD中字'])
    const unlabeled = show('unnamed', ['第 1 集'])
    const main = show('main', ['正片'])
    const rows = episodeQueue([preview, trailer, feature, unlabeled, main])
    expect(startEpisode(rows)).toMatchObject({ film: feature, ep: 1 })
    expect(rows[0].routes.map((r) => r.film.key)).toEqual(['movie', 'unnamed', 'main'])
    expect(startEpisode(rows, { film: trailer, line: 0, ep: 0, time: 5, duration: 30 })).toBeUndefined()
    expect(episodeQueue([main, unlabeled])[0].routes).toHaveLength(2)
    expect(episodeQueue([show('p1', ['第1集']), show('p2', ['第2集']), main]).map((p) => p.number)).toEqual([
      1, 2,
    ])
  })
  it('合集单独可播，分集与合集不借用线路或观看进度', () => {
    const whole = show('whole', ['第 1 集'])
    whole.lines[0].name = '全集'
    const series = show('episodes', ['第1集', '第2集'])
    const parts = episodeQueue([whole, series])
    const collection = episodeQueue([whole, series], true)
    expect(parts.map((item) => item.routes.length)).toEqual([1, 1])
    expect(collection).toHaveLength(1)
    expect(collection[0].routes[0].film).toBe(whole)
    expect(episodeQueue([whole])).toHaveLength(1)
    const entry = { film: whole, line: 0, ep: 0, time: 15, duration: 90 }
    expect(startEpisode(parts, entry)).toBeUndefined()
    expect(startEpisode(collection, { ...entry, film: series })).toBeUndefined()
  })
  it('只有单集的补充线路只能合并同名分段，不借用单独正片或多条预告', () => {
    const cut = show('cut', ['第1集上', '第1集下'])
    const second = show('other', ['第 1 集下'])
    const trailer = show('trailer', ['第1集', '第2集'])
    trailer.lines[0].name = '预告片'
    const parts = episodeQueue([cut, second, trailer, show('movie', ['正片'])])
    expect(parts.map((row) => row.routes.map((r) => r.film.key))).toEqual([['cut'], ['cut', 'other']])
  })
  it('从集名和线路识别分辨率，区分集号和码率，清晰度标签不影响同集匹配', () => {
    const film = show('qualities', ['第1集'])
    film.lines = [
      ['4K HDR', '第1集'],
      ['高清', '第01集 [1080P]'],
      ['1280×720', 'EP01'],
      ['1920x1080', '第1集 480p'],
      ['蓝光 1080kbps', '第1集'],
      ['４Ｋ', '第1集'],
      ['高清', '第1集（1080P60）'],
    ].map(([name, episode], index) => ({
      name,
      episodes: [{ name: episode, url: 'https://a.test/' + index }],
    }))
    const rows = episodeQueue([film, b])
    expect(rows[0].routes.map((r) => r.height)).toEqual([
      2160,
      1080,
      720,
      480,
      undefined,
      2160,
      1080,
      undefined,
    ])
    expect(startEpisode(episodeQueue([b]), { film, line: 1, ep: 0, time: 5, duration: 30 })).toMatchObject({
      film: b,
      ep: 0,
    })
  })
  it('相同地址只保留一条线路，采用有效分辨率，不将集号误识别为画质', () => {
    const film = show('labels', ['第1080集', '第1081集'])
    film.lines.push({ name: '8K', episodes: [film.lines[0].episodes[1]] })
    const [first, second] = episodeQueue([film])
    expect(first.routes[0].height).toBeUndefined()
    expect(second.routes).toHaveLength(1)
    expect(second.routes[0].height).toBe(4320)
  })
  it('单集电影切换片源或版本名变化时仍匹配正片，预告片不误匹配正片', () => {
    const oldFilm = {
      ...show('old-movie', ['TC']),
      title: '泥面人',
      year: '2026',
      genre: '科幻片',
    }
    const hdFilm = {
      ...show('hd-movie', ['HD中字']),
      title: '泥面人',
      year: '2026',
      genre: '科幻片',
    }
    const rows = episodeQueue([hdFilm])
    expect(startEpisode(rows, { film: oldFilm, line: 0, ep: 0, time: 569, duration: 6600 })).toMatchObject({
      film: hdFilm,
      line: 0,
      ep: 0,
    })
    const trailer = {
      ...show('movie-trailer', ['预告']),
      title: '泥面人',
      year: '2026',
      genre: '科幻片',
    }
    expect(startEpisode(rows, { film: trailer, line: 0, ep: 0, time: 15, duration: 120 })).toBeUndefined()
  })
})
