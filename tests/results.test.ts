import { fixtureGroups } from './fixtures/catalog'
import { describe, expect, it, vi } from 'vitest'
import {
  createClient,
  external,
  type PlatformAdapter,
  type Source,
  type StreamSearchHandlers,
  type StreamSearchRequest,
} from '@kuritv/core'
import { createResultSession } from '../packages/ui-web/src/discover/useResults'
import { createAppQueryClient } from '../packages/ui-web/src/storage/query'

const source: Source = { kind: 'cms', url: 'https://source.test', name: '本地名称' }
const slots = [31, 41].map((categoryId) => ({ source, categoryId }))

function film(title: string) {
  return {
    ...external(title, [{ name: '正片', url: 'https://media.test/' + title }], 'link'),
    source: { ...source, name: '服务端名称' },
    canonical: {
      contentClass: 'feature' as const,
      primaryKind: 'movie' as const,
      normTitle: title,
      confidence: 'high' as const,
      genres: [],
      regions: [],
      secondaryKinds: [],
    },
  }
}

function session(query = '影片') {
  const client = createClient({} as PlatformAdapter, '/api', vi.fn())
  const cache = createAppQueryClient()
  const rounds: {
    request: StreamSearchRequest
    events: StreamSearchHandlers
    reject: (error: Error) => void
  }[] = []
  vi.spyOn(client, 'streamSearch').mockImplementation(
    (request, events) => new Promise((_, reject) => rounds.push({ request, events, reject })),
  )
  const open = () => createResultSession(client, cache, slots, query)
  const first = open()
  let state = first.initial
  const active = first.start((next) => {
    state = next
  })
  const latest = () => rounds[rounds.length - 1]
  const batch = (index: number, title?: string, error?: string) => {
    latest().events.onBatch?.({
      index,
      kind: source.kind,
      url: source.url,
      films: title ? [film(title)] : [],
      error,
    })
  }
  const groups = (titles: string[], final = true) => {
    const total = latest().request.queries.length
    latest().events.onGroups?.({
      groups: fixtureGroups(titles.map(film)).map((group) => ({
        ...group,
        members: group.members.map((member) => ({ ...member, workId: undefined })),
      })),
      total,
      completed: final ? total : 1,
      final,
    })
  }
  return {
    ...active,
    open,
    rounds,
    batch,
    groups,
    done: () => latest().events.onDone?.(),
    interrupt: async () => {
      latest().reject(Error('流中断'))
      await Promise.resolve()
    },
    get state() {
      return state
    },
    get titles() {
      return state.groups.map((group) => group.members[0].title)
    },
    get pages() {
      return latest().request.queries.map(({ category, page }) => [category, page])
    },
  }
}

describe('多分类流式翻页', () => {
  it('浏览时只展示稳定分组，最终排名和翻页不挤走已展示的作品', () => {
    vi.useFakeTimers()
    const flow = session('')
    try {
      flow.batch(0, '影片甲')
      expect(flow.titles).toEqual([])
      flow.groups(['影片甲'], false)
      vi.advanceTimersByTime(200)
      expect(flow.titles).toEqual([])
      flow.groups(['影片乙', '影片甲'], false)
      vi.advanceTimersByTime(200)
      expect(flow.titles).toEqual([])
      vi.advanceTimersByTime(1000)
      expect(flow.titles).toEqual(['影片乙', '影片甲'])
      flow.batch(1, '影片丙')
      flow.groups(['影片丙', '影片甲', '影片乙'])
      flow.done()
      expect(flow.titles).toEqual(['影片乙', '影片甲', '影片丙'])
      flow.load(false)
      flow.batch(0, '影片丁')
      flow.batch(1)
      flow.groups(['影片丁'])
      flow.done()
      expect(flow.titles).toEqual(['影片乙', '影片甲', '影片丙', '影片丁'])
    } finally {
      flow.dispose()
      vi.useRealTimers()
    }
  })

  it('连续收到分组时也有等待上限，断流后保留已到的影片', async () => {
    vi.useFakeTimers()
    const flow = session('')
    try {
      flow.batch(0, '影片甲')
      for (let i = 0; i < 5; i++) {
        flow.groups(['影片甲'], false)
        vi.advanceTimersByTime(250)
      }
      expect(flow.titles).toEqual(['影片甲'])
      flow.batch(1, '影片乙')
      await flow.interrupt()
      expect(flow.titles).toEqual(['影片甲', '影片乙'])
      expect(flow.state.pageFailed).toBe(true)
    } finally {
      flow.dispose()
      vi.useRealTimers()
    }
  })

  it('浏览快速完成时立即显示最终排序，切走后不再发布等待中的片单', () => {
    vi.useFakeTimers()
    try {
      const flow = session('')
      flow.batch(0, '影片甲')
      flow.groups(['影片甲'], false)
      flow.batch(1, '影片乙')
      flow.groups(['影片乙', '影片甲'])
      flow.done()
      expect(flow.titles).toEqual(['影片乙', '影片甲'])
      const left = session('')
      left.batch(0, '影片丙')
      left.groups(['影片丙'], false)
      left.dispose()
      vi.runOnlyPendingTimers()
      expect(left.titles).toEqual([])
      expect(flow.titles).toEqual(['影片乙', '影片甲'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('最后一批和最终分组之间均不能翻页，下一页保留完整首屏与独立缓存', () => {
    const flow = session()
    flow.batch(0, '影片甲')
    flow.groups(['影片甲'], false)
    flow.batch(1, '影片乙')
    flow.load(false)
    expect(flow.rounds).toHaveLength(1)
    flow.groups(['影片甲', '影片乙'])
    flow.load(false)
    expect(flow.state.done).toBe(false)
    expect(flow.rounds).toHaveLength(1)
    expect(flow.open().initial.done).toBe(false)
    flow.done()
    expect(flow.state.done).toBe(true)
    for (const group of flow.state.groups) {
      expect(group.members[0].source).toBe(source)
      expect(group.members[0].workId).toBe(group.id)
    }
    flow.load(false)
    expect(flow.pages).toEqual([
      [31, 2],
      [41, 2],
    ])
    flow.batch(1)
    flow.batch(0, '影片丙')
    flow.groups(['影片丙'])
    flow.done()
    expect(flow.titles).toEqual(['影片甲', '影片乙', '影片丙'])
    const cached = flow.open().initial
    expect(cached.done).toBe(true)
    expect(cached.batches.map((row) => row.page)).toEqual([1, 1])
    expect(cached.groups.map((group) => group.members[0].title)).toEqual(['影片甲', '影片乙'])
    flow.load(false)
    expect(flow.pages).toEqual([[31, 3]])
  })

  it('完整首屏只复用 90 秒，过期后重新检索', () => {
    vi.useFakeTimers()
    const flow = session()
    try {
      flow.batch(0, '影片甲')
      flow.batch(1)
      flow.groups(['影片甲'])
      flow.done()
      vi.advanceTimersByTime(89999)
      expect(flow.open().initial.done).toBe(true)
      vi.advanceTimersByTime(1)
      expect(flow.open().initial.done).toBe(false)
    } finally {
      flow.dispose()
      vi.useRealTimers()
    }
  })

  it('局部片源失败不缓存，只重试失败的分类', () => {
    const flow = session()
    flow.batch(0, undefined, '请求超时')
    flow.batch(1, '影片乙')
    flow.groups(['影片乙'])
    flow.done()
    expect(flow.state.pageFailed).toBe(false)
    expect(flow.open().initial.done).toBe(false)
    flow.load(true)
    expect(flow.pages).toEqual([[31, 1]])
    flow.batch(0, '影片甲')
    flow.groups(['影片甲'])
    flow.done()
    expect(flow.titles).toEqual(['影片乙', '影片甲'])
  })

  it('首批缺少分类元数据时仍可展示，断流保留服务端分组和未分组影片', async () => {
    const flow = session()
    const raw = (title: string) => ({ ...film(title), canonical: undefined })
    const events = flow.rounds[0].events
    events.onBatch?.({ index: 0, kind: 'cms', url: source.url, films: [raw('影片甲')] })
    expect(flow.titles).toEqual(['影片甲'])
    expect(flow.state.groups[0].canonical.contentClass).toBe('unknown')
    const group = { ...fixtureGroups([film('影片甲')])[0], id: 'server-id', score: 987 }
    events.onGroups?.({ groups: [group], completed: 1, total: 2, final: false })
    events.onBatch?.({ index: 1, kind: 'cms', url: source.url, films: [raw('影片乙')] })
    await flow.interrupt()
    expect(flow.titles).toEqual(['影片甲', '影片乙'])
    expect(flow.state.groups[0]).toMatchObject({ id: 'server-id', score: 987 })
    expect(flow.open().initial.done).toBe(false)
  })

  it('部分批次断流时保留已到结果，未到批次保持原页可重试', async () => {
    const flow = session()
    flow.batch(1, '影片乙')
    await flow.interrupt()
    expect(flow.state.pageFailed).toBe(true)
    expect(flow.state.batches[0]).toMatchObject({ loading: false, error: '流中断', page: 1 })
    expect(flow.state.batches[0].ended).toBeFalsy()
    expect(flow.titles).toEqual(['影片乙'])
    expect(flow.open().initial.done).toBe(false)
    flow.load(true)
    expect(flow.pages).toEqual([[31, 1]])
    flow.batch(0, '影片甲')
    flow.groups(['影片甲'])
    flow.done()
    expect(flow.titles).toEqual(['影片乙', '影片甲'])
    expect(flow.state.pageFailed).toBe(false)
  })

  it('缺最终分组时补齐已到影片，整页重试不误判末页', async () => {
    const flow = session()
    flow.batch(0, '影片甲')
    flow.groups(['影片甲'], false)
    flow.batch(1, '影片乙')
    await flow.interrupt()
    expect(flow.titles).toEqual(['影片甲', '影片乙'])
    expect(flow.state.pageFailed).toBe(true)
    expect(flow.open().initial.done).toBe(false)
    flow.load(true)
    expect(flow.pages).toEqual([
      [31, 1],
      [41, 1],
    ])
    flow.batch(0, '影片甲')
    flow.batch(1, '影片乙')
    flow.groups(['影片甲', '影片乙'])
    flow.done()
    expect(flow.titles).toEqual(['影片甲', '影片乙'])
    flow.load(false)
    expect(flow.pages).toEqual([
      [31, 2],
      [41, 2],
    ])
  })

  it('切换搜索后旧请求不能发布状态或写入缓存', () => {
    const flow = session()
    const before = flow.state
    flow.dispose()
    flow.batch(0, '影片甲')
    flow.batch(1, '影片乙')
    flow.groups(['影片甲', '影片乙'])
    flow.done()
    expect(flow.state).toBe(before)
    expect(flow.open().initial.done).toBe(false)
  })
})
