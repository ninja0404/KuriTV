import { multiQualityFilm } from './fixtures/films'
import { act, createElement, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  availableFilms,
  createClient,
  external,
  formatRouteDisplayList,
  type Client,
  type Entry,
  type Film,
  type PlatformAdapter,
} from '@kuritv/core'
import { RuntimeContext } from '../packages/ui-web/src/runtime'
import { usePlaybackPlan } from '../packages/ui-web/src/player/usePlaybackPlan'
import { QualityPanel } from '../packages/ui-web/src/player/QualityPanel'

type Plan = ReturnType<typeof usePlaybackPlan>

async function mountPlan(
  group: Film[],
  configure?: (client: Client) => void,
  active = group,
  entry?: Entry,
) {
  const makeNode = (nodeType: number, tagName = 'DIV') => ({
    nodeType,
    tagName,
    nodeName: tagName,
    style: {},
    childNodes: [] as unknown[],
    firstChild: null,
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    removeChild() {},
    insertBefore() {},
  })
  const win = { HTMLIFrameElement: class {} }
  const doc = {
    ...makeNode(9, '#document'),
    ownerDocument: null,
    defaultView: win,
    documentElement: makeNode(1, 'HTML'),
    createElement: (tag: string) => makeNode(1, tag.toUpperCase()),
    activeElement: null,
  }
  const container = { ...makeNode(1, 'DIV'), ownerDocument: doc }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', Object.assign(win, globalThis))
  vi.stubGlobal('document', doc)

  const { createRoot } = await import('react-dom/client')
  const sources = active.map((film) => film.source)
  const client = createClient({} as PlatformAdapter, '/api', vi.fn())
  client.inspectStream = vi.fn(async () => [])
  configure?.(client)

  let current!: Plan
  function View() {
    current = usePlaybackPlan(group, entry, sources)
    return null
  }
  const root = createRoot(container as unknown as Element)
  await act(async () => {
    root.render(createElement(RuntimeContext.Provider, { value: client }, createElement(View)))
  })
  return {
    get plan() {
      return current
    },
    async run(fn: (plan: Plan) => void) {
      await act(async () => {
        fn(current)
      })
    },
    async unmount() {
      await act(async () => {
        root.unmount()
      })
    },
  }
}

function series(id: string): Film {
  return {
    ...external(
      '测试剧',
      [1, 2].map((n) => ({ name: '第' + n + '集', url: 'https://' + id + '.test/' + n + '.m3u8' })),
      'link',
    ),
    key: id,
    year: '2025',
    source: { kind: 'cms', name: id, url: 'https://' + id + '.test/api' },
  }
}

function render(group: Film[], actions: ((plan: Plan) => void)[] = [], active = group, separate = false) {
  const sources = active.map((film) => film.source)
  const client = createClient({} as PlatformAdapter, '/api', vi.fn())
  client.streamHeights = (url) =>
    url.endsWith('1.m3u8') ? (url.includes('a.test') ? [1080, 720] : [720, 360]) : []
  client.streamVariant = (url, height) =>
    !separate && client.streamHeights(url).includes(height) ? url + '?quality=' + height : undefined
  let result!: Plan
  function View() {
    const [step, setStep] = useState(0)
    result = usePlaybackPlan(group, undefined, sources)
    if (step < actions.length) {
      actions[step](result)
      setStep(step + 1)
    }
    return null
  }
  renderToStaticMarkup(createElement(RuntimeContext.Provider, { value: client }, createElement(View)))
  return result
}

describe('播放计划', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const a = series('a')
  const b = series('b')
  it('在线多档视频立即绑定 MP4，切换固定画质也无需等测速', () => {
    expect(render([multiQualityFilm]).url).toBe(multiQualityFilm.lines[0].episodes[0].url)
    expect(render([multiQualityFilm], [(plan) => plan.line(2)]).url).toBe(multiQualityFilm.lines[2].episodes[0].url)
  })
  it('手选后仅显示这条线路的画质，切画质、切回自动都保持手选线路', () => {
    const choose = (plan: Plan) => plan.line(1)
    const quality = (plan: Plan) => plan.quality(720)
    expect(render([a, b], [choose]).heights).toEqual([720, 360])
    expect(render([a, b], [choose, quality]).url).toBe('https://b.test/1.m3u8?quality=720')
    expect(render([a, b], [choose, quality, (plan) => plan.quality()]).url).toBe('https://b.test/1.m3u8')
  })
  it('新一集恢复自动，旧档位和线路不会阻断下一集唯一的地址', () => {
    const first = { ...a, lines: [{ ...a.lines[0], episodes: a.lines[0].episodes.slice(0, 1) }] }
    const plan = render([first, b], [(p) => p.line(1), (p) => p.quality(720), (p) => p.change(1)])
    expect(plan.choice.manual).toBeUndefined()
    expect(plan.choice.height).toBeUndefined()
    expect(plan.url).toBe('https://b.test/2.m3u8')
  })
  it('没有独立播放地址时，原生播放器不提供虚假的画质选择', () => {
    expect(render([a], [], [a], true).heights).toEqual([])
  })
  it('首个来源缺少线路时仍直接播放其他来源的当前集', () => {
    const missing = { ...a, lines: [] }
    const plan = render([missing, b])
    expect(plan.error).toBe('')
    expect(plan.url).toBe('https://b.test/1.m3u8')
    expect(plan.episodes).toHaveLength(2)
  })
  it('启用来源同时匹配类型和地址，文件、手动链接独立于订阅列表', () => {
    const local = external('本地', [{ name: '本地', url: 'blob:local' }], 'file')
    const link = external('链接', [{ name: '链接', url: 'https://a.test/file.mp4' }], 'link')
    const group = [local, link]
    expect(availableFilms([...group, a, b], [{ ...a.source, kind: 'm3u' }, b.source])).toEqual([...group, b])
  })
  it('禁用源不进播放队列，也不会因为它缺少线路而永久等待', () => {
    const missing = { ...a, lines: [] }
    expect(render([missing, b], [], [b]).url).toBe('https://b.test/1.m3u8')
    expect(render([missing], [], []).error).toMatch(/没有可用/)
  })
  it('按标准档位精准切流并暴露各线路清晰度映射', () => {
    const wide = {
      ...a,
      lines: [{ name: '1040p', episodes: [{ name: '第1集', url: 'https://wide.test/1.m3u8' }] }],
    }
    const sources = [wide.source]
    const client = createClient({} as PlatformAdapter, '/api', vi.fn())
    client.streamHeights = (url) => (url.includes('wide.test') ? [1040] : [])
    client.streamVariant = (url, height) =>
      url.includes('wide.test') && height === 1040 ? url + '?h=1040' : undefined
    let result!: Plan
    function View() {
      const [step, setStep] = useState(0)
      result = usePlaybackPlan([wide], undefined, sources)
      if (step === 0) {
        result.quality(1080)
        setStep(1)
      }
      return null
    }
    renderToStaticMarkup(createElement(RuntimeContext.Provider, { value: client }, createElement(View)))
    expect(result.url).toBe('https://wide.test/1.m3u8?h=1040')
    expect(result.routeHeights.get('https://wide.test/1.m3u8')).toBe(1040)
    expect(result.activeRouteHeight).toBe(1040)
  })
  it('清晰度面板单画质展示当前画质与说明，多片源展示次级切换片源入口', () => {
    const routes = [
      { film: a, line: 0, ep: 0, url: a.lines[0].episodes[0].url, height: 1080 },
      { film: b, line: 0, ep: 0, url: b.lines[0].episodes[0].url, height: 720 },
    ]
    const displayRoutes = formatRouteDisplayList(
      routes.map(({ film, height }) => ({ sourceName: film.source.name, height })),
    )
    const singleHtml = renderToStaticMarkup(
      createElement(QualityPanel, {
        view: 'quality',
        fixedQuality: false,
        routes: [routes[0]],
        activeRoute: routes[0],
        heights: [],
        displayRoutes: displayRoutes.slice(0, 1),
        trackLevels: [],
        trackQuality: -1,
        activeHeight: 1080,
        activeLabel: '1080P',
        hasLines: false,
        onSelectQuality: vi.fn(),
        onSelectFixed: vi.fn(),
        onSelectTrack: vi.fn(),
        onSelectLine: vi.fn(),
        onOpenLines: vi.fn(),
        onDismiss: vi.fn(),
      }),
    )
    expect(singleHtml).toMatch(/>1080P<\/span><span class="quality-detail">蓝光</)
    expect(singleHtml).toContain('当前影片仅提供此画质')
    expect(singleHtml).not.toContain('切换片源')

    const multiHtml = renderToStaticMarkup(
      createElement(QualityPanel, {
        view: 'quality',
        fixedQuality: false,
        routes,
        activeRoute: routes[0],
        heights: [1080, 720],
        displayRoutes,
        activeHeight: 1080,
        activeLabel: '1080P',
        trackLevels: [],
        trackQuality: -1,
        hasLines: true,
        onSelectQuality: vi.fn(),
        onSelectFixed: vi.fn(),
        onSelectTrack: vi.fn(),
        onSelectLine: vi.fn(),
        onOpenLines: vi.fn(),
        onDismiss: vi.fn(),
      }),
    )
    expect(multiHtml).toContain('当前 1080P')
    expect(multiHtml).toMatch(/>1080P<\/span><span class="quality-detail">蓝光</)
    expect(multiHtml).toMatch(/>720P<\/span><span class="quality-detail">高清</)
    expect(multiHtml).not.toContain('播放卡顿或有水印？')
    expect(multiHtml).toContain('切换片源 (2)')

    const linesHtml = renderToStaticMarkup(
      createElement(QualityPanel, {
        view: 'lines',
        fixedQuality: false,
        routes,
        activeRoute: routes[0],
        heights: [1080, 720],
        displayRoutes,
        activeHeight: 1080,
        activeLabel: '1080P',
        trackLevels: [],
        trackQuality: -1,
        hasLines: true,
        onSelectQuality: vi.fn(),
        onSelectFixed: vi.fn(),
        onSelectTrack: vi.fn(),
        onSelectLine: vi.fn(),
        onOpenLines: vi.fn(),
        onDismiss: vi.fn(),
      }),
    )
    expect(linesHtml).toContain('自动选择')
    expect(linesHtml).toContain('优先高画质与流畅线路')
    expect(linesHtml).toContain('a')
    expect(linesHtml).toContain('1080P')
    expect(linesHtml).toContain('b')
    expect(linesHtml).toContain('720P')
    expect(linesHtml).not.toContain('线路 1')
  })

  it('全冷超时返回 undefined 时无缝回退起播首线，失败后自动依次切换备线至最多 3 次', async () => {
    const c = series('c')
    const d = series('d')
    const e = series('e')
    const selectStream = vi.fn(async () => undefined)
    const mounted = await mountPlan([a, b, c, d, e], (client) => {
      client.selectStream = selectStream
    })
    try {
      expect(mounted.plan.error).toBe('')
      expect(mounted.plan.route?.url).toBe('https://a.test/1.m3u8')
      expect(mounted.plan.url).toBe('https://a.test/1.m3u8')

      let recovered = false
      await mounted.run((plan) => {
        recovered = plan.recover()
      })
      expect(recovered).toBe(true)
      expect(mounted.plan.error).toBe('')
      expect(mounted.plan.url).toBe('https://b.test/1.m3u8')

      await mounted.run((plan) => {
        recovered = plan.recover()
      })
      expect(recovered).toBe(true)
      expect(mounted.plan.url).toBe('https://c.test/1.m3u8')

      await mounted.run((plan) => {
        recovered = plan.recover()
      })
      expect(recovered).toBe(true)
      expect(mounted.plan.url).toBe('https://d.test/1.m3u8')

      await mounted.run((plan) => {
        recovered = plan.recover()
      })
      expect(recovered).toBe(false)
      expect(mounted.plan.choice.failed).toHaveLength(3)
    } finally {
      await mounted.unmount()
    }
  })

  it('显式锁定画质且无匹配候选或探测不符时保留清晰度错误提示，绝不静默降级播放错误画质', async () => {
    const selectStream = vi.fn(async () => undefined)
    const mounted = await mountPlan([a, b], (client) => {
      client.selectStream = selectStream
      client.streamHeights = (url) => (url.includes('a.test') ? [1080, 720] : [720])
      client.streamVariant = (url, height) =>
        client.streamHeights(url).includes(height) ? url + '?h=' + height : undefined
    })
    try {
      await mounted.run((plan) => plan.quality(2160))
      expect(mounted.plan.route).toBeUndefined()
      expect(mounted.plan.url).toBeUndefined()
      expect(mounted.plan.error).toBe('当前画质暂时无法播放，请切换画质')
    } finally {
      await mounted.unmount()
    }

    const hintedA = {
      ...a,
      lines: [{ name: '1080p', episodes: [{ name: '第1集', url: 'https://hint-a.test/1.m3u8' }] }],
    }
    const hintedB = {
      ...b,
      lines: [{ name: '1080p', episodes: [{ name: '第1集', url: 'https://hint-b.test/1.m3u8' }] }],
    }
    let probed = false
    const disproven = await mountPlan([hintedA, hintedB], (client) => {
      client.streamHeights = () => (probed ? [720] : [])
      client.streamVariant = (url, height) => (probed && height === 720 ? url + '?h=720' : undefined)
      client.selectStream = vi.fn(async (_urls, _signal, _hints, target) => {
        if (target === 1080) probed = true
        return undefined
      })
    })
    try {
      await disproven.run((plan) => plan.quality(1080))
      expect(disproven.plan.route).toBeUndefined()
      expect(disproven.plan.url).toBeUndefined()
      expect(disproven.plan.error).toBe('当前画质暂时无法播放，请切换画质')
    } finally {
      await disproven.unmount()
    }
  })

  it('单集电影带不同片源旧历史点进播放时自动选最高可播放画质源并保留续播；历史不兼容时自动回退首集不卡死', async () => {
    const movie = (id: string, epName: string, lineName: string): Film => ({
      ...external('泥面人', [{ name: epName, url: `https://${id}.test/movie.m3u8` }], 'link'),
      key: id,
      year: '2026',
      genre: '科幻片',
      source: { kind: 'cms', name: id, url: `https://${id}.test/api` },
      lines: [{ name: lineName, episodes: [{ name: epName, url: `https://${id}.test/movie.m3u8` }] }],
    })
    const low = movie('low', 'HD中字', '720P')
    const high = movie('high', '正片', '1080P')
    const oldHistoryFilm = movie('retired', 'TC', '高清')
    const entry: Entry = { film: oldHistoryFilm, line: 0, ep: 0, time: 569, duration: 6000 }

    const mounted = await mountPlan(
      [low, high],
      (client) => {
        client.selectStream = vi.fn(async () => 'https://high.test/movie.m3u8')
      },
      [low, high],
      entry,
    )
    try {
      expect(mounted.plan.index).toBe(0)
      expect(mounted.plan.resumed).toBe(true)
      expect(mounted.plan.error).toBe('')
      expect(mounted.plan.url).toBe('https://high.test/movie.m3u8')
    } finally {
      await mounted.unmount()
    }

    const trailerEntry: Entry = {
      film: movie('trailer', '预告片', '预告线路'),
      line: 0,
      ep: 0,
      time: 40,
      duration: 90,
    }
    const fallback = await mountPlan(
      [low, high],
      (client) => {
        client.selectStream = vi.fn(async () => 'https://high.test/movie.m3u8')
      },
      [low, high],
      trailerEntry,
    )
    try {
      expect(fallback.plan.index).toBe(0)
      expect(fallback.plan.resumed).toBe(false)
      expect(fallback.plan.error).toBe('')
      expect(fallback.plan.url).toBe('https://high.test/movie.m3u8')
    } finally {
      await fallback.unmount()
    }
  })
})
