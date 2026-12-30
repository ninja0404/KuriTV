import type { RouteState } from '@kuritv/core'
import {
  createBrowserNavigation,
  createMemoryNavigation,
  formatRoute,
  parseRoute,
  routePaths,
} from '@kuritv/ui-web/router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createDesktopPlatform } from '../apps/desktop/src/platform'
import { createWebPlatform } from '../apps/web/src/platform'

describe('Web 端 URL 路由', () => {
  it('双向映射全部频道与设置面板', () => {
    for (const [path, state] of [
      ['/', { channel: '精选' }],
      ['/tv', { channel: '电视剧' }],
      ['/movies', { channel: '电影' }],
      ['/shorts', { channel: '短剧' }],
      ['/anime', { channel: '动漫' }],
      ['/variety', { channel: '综艺' }],
      ['/docs', { channel: '纪录片' }],
      ['/live', { channel: '直播' }],
      ['/favorites', { channel: '精选', panels: ['我的收藏'] }],
      ['/history', { channel: '精选', panels: ['观看历史'] }],
      ['/downloads', { channel: '精选', panels: ['下载管理'] }],
      ['/sources', { channel: '精选', panels: ['片源管理'] }],
      ['/settings', { channel: '精选', panels: ['设置'] }],
    ] satisfies [string, RouteState][]) {
      expect(parseRoute(path, '')).toEqual(state)
      expect(formatRoute(state)).toBe(path)
    }
  })

  it('解析搜索关键词、容忍尾部斜杠并对未知路径回退精选', () => {
    expect(parseRoute('/search', '?q=%E8%A5%BF%E6%B8%B8%E8%AE%B0')).toEqual({
      channel: '精选',
      query: '西游记',
    })
    expect(formatRoute({ channel: '电影', query: ' 西游记 ' })).toBe('/search?q=%E8%A5%BF%E6%B8%B8%E8%AE%B0')
    expect(parseRoute('/search', '?q=   ')).toEqual({ channel: '精选' })
    expect(parseRoute('/tv/', '')).toEqual({ channel: '电视剧' })
    expect(parseRoute('/unknown/page', '')).toEqual({ channel: '精选' })
  })
})

function createBrowser(path: string) {
  const location = new URL(path, 'https://kuritv.test')
  const events = new EventTarget()
  const entries: { state: unknown; path: string }[] = [{ state: null, path }]
  let index = 0
  function move(delta: number) {
    if (!entries[index + delta]) return
    index += delta
    location.href = new URL(entries[index].path, location).href
    events.dispatchEvent(new Event('popstate'))
  }
  const history = {
    get state() {
      return entries[index].state
    },
    get length() {
      return entries.length
    },
    replaceState(state: unknown, _title: string, path: string) {
      entries[index] = { state: structuredClone(state), path }
      location.href = new URL(path, location).href
    },
    pushState(state: unknown, _title: string, path: string) {
      entries.splice(++index)
      this.replaceState(state, _title, path)
    },
    back: () => move(-1),
    forward: () => move(1),
  }
  vi.stubGlobal('window', Object.assign(events, { history, location }))
  return { history, location, nav: createBrowserNavigation() }
}

describe('Web 浏览器历史', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('首屏规范化替换原条目，直达面板不会回退到站外', () => {
    const { nav, location, history } = createBrowser('/settings/')
    history.replaceState({ external: 'preserved' }, '', '/settings/')
    nav.write(nav.read(), true)
    expect(location.pathname).toBe('/settings')
    expect(history.state).toMatchObject({ external: 'preserved' })
    expect(history.length).toBe(1)
    expect(nav.back?.({ channel: '精选' })).toBe(false)
    nav.write({ channel: '精选' }, true)
    expect(history.length).toBe(1)
    expect(location.pathname).toBe('/')
  })

  it('搜索与嵌套面板在前进、后退与刷新后保留频道及完整上下文', () => {
    const { nav, history, location } = createBrowser('/movies')
    const movies = { channel: '电影', panels: [] }
    const search = { ...movies, query: '试片 A' }
    const settings = { ...search, panels: ['设置'] }
    const sources = { ...search, panels: ['设置', '片源管理'] }
    const changed = vi.fn()
    const unsubscribe = nav.subscribe(changed)
    nav.write(movies, true)
    nav.write(search)
    nav.write(settings)
    nav.write(sources)
    nav.write(sources)
    expect(location.pathname).toBe('/sources')
    expect(history.length).toBe(4)
    expect(createBrowserNavigation().read()).toEqual(sources)
    expect(nav.back?.(settings)).toBe(true)
    expect(changed).toHaveBeenLastCalledWith(settings)
    history.back()
    expect(changed).toHaveBeenLastCalledWith(search)
    expect(location.search).toBe('?q=' + encodeURIComponent('试片 A'))
    history.forward()
    expect(changed).toHaveBeenLastCalledWith(settings)
    unsubscribe()
    history.back()
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('播放在原地址创建临时历史条目，返回只关闭播放层', () => {
    const { nav, history, location } = createBrowser('/shorts')
    const shorts = { channel: '短剧' }
    nav.write(shorts, true)
    nav.write({ ...shorts, player: true })
    expect(history.length).toBe(2)
    expect(location.pathname).toBe('/shorts')
    expect(nav.back?.({ channel: '电影' })).toBe(false)
    const changed = vi.fn()
    nav.subscribe(changed)
    history.back()
    expect(changed).toHaveBeenCalledWith(shorts)
    expect(location.pathname).toBe('/shorts')
    history.forward()
    expect(nav.back?.(shorts)).toBe(true)
    expect(nav.read()).toEqual(shorts)
  })

  it('忽略与当前地址不一致或格式无效的历史记录', () => {
    const { nav, history } = createBrowser('/movies')
    nav.write({ channel: '电影' }, true)
    history.replaceState(history.state, '', '/live')
    expect(nav.read()).toEqual({ channel: '直播' })
    history.replaceState({ kuritv: { route: { channel: '电影', panels: '设置' } } }, '', '/settings')
    expect(nav.read()).toEqual({ channel: '精选', panels: ['设置'] })
  })

  it('网页和桌面使用同一套路由定义，浏览器和内存历史彼此独立', () => {
    const { location } = createBrowser('/docs')
    vi.stubGlobal('localStorage', { getItem: () => null })
    const web = createWebPlatform().navigation!
    const desktop = createDesktopPlatform().navigation!
    expect(web.read()).toEqual({ channel: '纪录片' })
    expect(desktop.read()).toEqual({ channel: '精选' })
    const search = { channel: '电影', query: '旅行 + 城市' }
    const panel = { ...search, panels: ['设置', '下载管理'] }
    desktop.write(search)
    desktop.write(panel)
    expect(location.pathname).toBe('/docs')
    expect(formatRoute(desktop.read())).toBe('/downloads')
    expect(desktop.back?.(search)).toBe(true)
    expect(desktop.read()).toEqual(search)
    desktop.write(panel)
    expect(desktop.read()).toEqual(panel)
    web.write({ channel: '直播' })
    expect(location.pathname).toBe('/live')
    expect(desktop.read()).toEqual(panel)
  })
})

describe('共享导航与内存历史', () => {
  it('全部 14 条路径可直达，支持桌面端内存历史后退与播放器临时条目', () => {
    const nav = createMemoryNavigation('/movies')
    expect(routePaths).toHaveLength(14)
    for (const path of routePaths) {
      const initial = createMemoryNavigation(path === '/search' ? '/search?q=abc' : path)
      expect(formatRoute(initial.read()).split('?')[0]).toBe(path)
    }

    const movies: RouteState = { channel: '电影', panels: [] }
    const settings: RouteState = { channel: '电影', panels: ['设置'] }
    const downloads: RouteState = { channel: '电影', panels: ['设置', '下载管理'] }
    const playing: RouteState = { ...downloads, player: true }
    const changed = vi.fn()
    const unsubscribe = nav.subscribe(changed)

    nav.write(movies, true)
    nav.write(settings)
    nav.write(downloads)
    nav.write(playing)
    expect(nav.read()).toEqual(playing)
    expect(changed).not.toHaveBeenCalled()

    expect(nav.back?.(downloads)).toBe(true)
    expect(nav.read()).toEqual(downloads)
    expect(changed).toHaveBeenLastCalledWith(downloads)

    expect(nav.back?.(settings)).toBe(true)
    expect(nav.read()).toEqual(settings)
    expect(changed).toHaveBeenLastCalledWith(settings)

    unsubscribe()
    expect(nav.back?.(movies)).toBe(true)
    expect(changed).toHaveBeenCalledTimes(2)
  })
})
