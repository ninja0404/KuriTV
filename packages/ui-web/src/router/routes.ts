import { createBrowserHistory, createMemoryHistory, type RouterHistory } from '@tanstack/history'
import type { NavigationAdapter, RouteState } from '@kuritv/core'

export const channelSlugs: Record<string, string> = {
  精选: '/',
  电视剧: '/tv',
  电影: '/movies',
  短剧: '/shorts',
  动漫: '/anime',
  综艺: '/variety',
  纪录片: '/docs',
  直播: '/live',
}

export const panelSlugs: Record<string, string> = {
  我的收藏: '/favorites',
  观看历史: '/history',
  下载管理: '/downloads',
  片源管理: '/sources',
  设置: '/settings',
}

export const routePaths = [...Object.values(channelSlugs), '/search', ...Object.values(panelSlugs)]

const slugToChannel = Object.fromEntries(Object.entries(channelSlugs).map(([k, v]) => [v, k]))
const slugToPanel = Object.fromEntries(Object.entries(panelSlugs).map(([k, v]) => [v, k]))

export function parseRoute(pathname: string, search: string): RouteState {
  const clean = pathname === '/' ? '/' : pathname.replace(/\/+$/, '')
  if (clean === '/search') {
    const q = new URLSearchParams(search).get('q')?.trim() ?? ''
    return q ? { channel: '精选', query: q } : { channel: '精选' }
  }
  if (Object.hasOwn(slugToPanel, clean)) {
    return { channel: '精选', panels: [slugToPanel[clean]] }
  }
  if (Object.hasOwn(slugToChannel, clean)) {
    return { channel: slugToChannel[clean] }
  }
  return { channel: '精选' }
}

export function formatRoute(state: RouteState): string {
  const panel = state.panels?.at(-1)
  if (panel && Object.hasOwn(panelSlugs, panel)) return panelSlugs[panel]
  if (state.query?.trim()) return '/search?q=' + encodeURIComponent(state.query.trim())
  return Object.hasOwn(channelSlugs, state.channel) ? channelSlugs[state.channel] : '/'
}

export function routeIdentity(route: RouteState) {
  return JSON.stringify([route.channel, route.query?.trim() || '', route.panels ?? [], !!route.player])
}

type HistoryEntry = { route: RouteState; previous?: string }

function validSavedEntry(rawState: unknown, parsed: RouteState): HistoryEntry {
  const saved = (rawState as { kuritv?: HistoryEntry } | null | undefined)?.kuritv
  const route = saved?.route
  if (
    saved &&
    route &&
    typeof route.channel === 'string' &&
    Object.hasOwn(channelSlugs, route.channel) &&
    (route.query === undefined || typeof route.query === 'string') &&
    (route.player === undefined || typeof route.player === 'boolean') &&
    (route.panels === undefined ||
      (Array.isArray(route.panels) &&
        route.panels.every((panel) => typeof panel === 'string' && Object.hasOwn(panelSlugs, panel)))) &&
    formatRoute(route) === formatRoute(parsed)
  ) {
    return saved
  }
  return { route: parsed }
}

function createSafeBrowserWindow(win: Window): Window {
  const wrappedHistory = {
    get state() {
      return win.history.state
    },
    get length() {
      return win.history.length
    },
    replaceState(state: unknown, title: string, url?: string | URL | null) {
      const currentUrl = win.location.pathname + win.location.search + win.location.hash
      const merged =
        url === undefined && win.history.state && typeof win.history.state === 'object'
          ? { ...(win.history.state as Record<string, unknown>), ...(state as Record<string, unknown>) }
          : state
      win.history.replaceState(merged, title, url ?? currentUrl)
    },
    pushState(state: unknown, title: string, url?: string | URL | null) {
      win.history.pushState(state, title, url)
    },
    back() {
      win.history.back()
    },
    forward() {
      win.history.forward()
    },
    go(delta?: number) {
      win.history.go?.(delta)
    },
  }

  return {
    get location() {
      return win.location
    },
    document: win.document ?? ({ baseURI: win.location.href } as Document),
    addEventListener: win.addEventListener.bind(win),
    removeEventListener: win.removeEventListener.bind(win),
    history: wrappedHistory,
  } as unknown as Window
}

function createNavigation(
  getHistory: () => RouterHistory,
  getLocation: () => { pathname: string; search: string; state: unknown },
): NavigationAdapter {
  function readEntry(): HistoryEntry {
    const { pathname, search, state } = getLocation()
    return validSavedEntry(state, parseRoute(pathname, search))
  }

  return {
    read: () => readEntry().route,
    write(route, replace = false) {
      const current = readEntry()
      const currentId = routeIdentity(current.route)
      if (!replace && routeIdentity(route) === currentId) return
      const history = getHistory()
      const target = formatRoute(route)
      const saved = { route, previous: replace ? current.previous : currentId }
      if (replace) {
        const state = getLocation().state
        const preserved = state && typeof state === 'object' ? state : {}
        history.replace(target, { ...preserved, kuritv: saved })
      } else history.push(target, { kuritv: saved })
      history.flush()
    },
    back(target) {
      if (readEntry().previous !== routeIdentity(target)) return false
      getHistory().back()
      return true
    },
    subscribe(onChange) {
      return getHistory().subscribe(({ action }) => {
        if (action.type === 'BACK' || action.type === 'FORWARD' || action.type === 'GO') {
          onChange(readEntry().route)
        }
      })
    },
  }
}

export function createBrowserNavigation(): NavigationAdapter {
  let history: RouterHistory | undefined
  return createNavigation(
    () => (history ??= createBrowserHistory({ window: createSafeBrowserWindow(window) })),
    () => ({
      pathname: window.location.pathname,
      search: window.location.search,
      state: window.history.state,
    }),
  )
}

export function createMemoryNavigation(initialPath = '/'): NavigationAdapter {
  const history = createMemoryHistory({ initialEntries: [initialPath] })
  return createNavigation(
    () => history,
    () => history.location,
  )
}
