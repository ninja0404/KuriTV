import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { channels, type RouteState, type Source } from '@kuritv/core'
import { createMemoryNavigation } from '../router'
import { useRuntime } from '../runtime'

type Options = {
  active: Source[]
  playing: boolean
  dismiss: () => void
  closePlayer: () => void
}

type Page = { channel: string; query?: string; panels: string[] }

const panelsAvailable = new Set(['设置', '片源管理', '我的收藏', '观看历史'])

function sameSourceMeta(a: Source, b: Source) {
  if (a.url !== b.url || a.name !== b.name || a.kind !== b.kind || a.access !== b.access) return false
  const ca = a.categories
  const cb = b.categories
  if (ca === cb) return true
  if (!ca || !cb) return false
  const keysA = Object.keys(ca)
  const keysB = Object.keys(cb)
  if (keysA.length !== keysB.length) return false
  return keysA.every((key) => ca[key as keyof typeof ca] === cb[key as keyof typeof cb])
}

function syncSources(list: Source[], activeByUrl: ReadonlyMap<string, Source>) {
  const next: Source[] = []
  let changed = false
  for (const item of list) {
    const current = activeByUrl.get(item.url)
    if (!current) {
      changed = true
      continue
    }
    if (!sameSourceMeta(item, current)) changed = true
    next.push(current)
  }
  return changed ? next : list
}

function restoreScroll(el: HTMLDivElement | null, top: number) {
  if (!el) return
  el.scrollTop = top
  if (el.scrollTop >= top - 1 || !el.firstElementChild) return
  const observer = new ResizeObserver(() => {
    el.scrollTop = top
    if (el.scrollTop >= top - 1) stop()
  })
  function stop() {
    observer.disconnect()
    el?.removeEventListener('wheel', stop)
    el?.removeEventListener('pointerdown', stop)
    el?.removeEventListener('keydown', stop)
  }
  observer.observe(el.firstElementChild)
  el.addEventListener('wheel', stop, { passive: true })
  el.addEventListener('pointerdown', stop)
  el.addEventListener('keydown', stop)
  return stop
}

export function useNavigation({ active, playing, dismiss, closePlayer }: Options) {
  const { platform } = useRuntime()
  const [fallbackAdapter] = useState(() => (platform.navigation ? undefined : createMemoryNavigation()))
  const adapter = platform.navigation ?? fallbackAdapter

  function validPanel(panel: string) {
    return panelsAvailable.has(panel) || (panel === '下载管理' && platform.downloads)
  }

  function pageFrom(route?: RouteState): Page {
    return {
      channel: route && channels.includes(route.channel) ? route.channel : '精选',
      query: route?.query?.trim() || undefined,
      panels: route?.panels?.filter(validPanel) ?? [],
    }
  }

  const [route, setRoute] = useState(() => pageFrom(adapter?.read()))
  const { channel, panels, query = '' } = route
  const base = query ? '搜索' : channel
  const page = panels.at(-1) ?? base
  const previous = panels.at(-2) ?? base
  const [text, setText] = useState(panels.length ? '' : query)
  const [searchSession, setSearchSession] = useState(() =>
    query ? { sources: active, channelSources: active, version: 1 } : undefined,
  )
  const overlay = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const searchContent = useRef<HTMLDivElement>(null)
  const scrollByPage = useRef(new Map<string, number>())
  const scrollPositions = useRef(new Map<string, number>())

  useLayoutEffect(() => {
    return restoreScroll(overlay.current, scrollByPage.current.get(page) ?? 0)
  }, [page])

  useLayoutEffect(() => {
    return restoreScroll(content.current, scrollPositions.current.get(channel) ?? 0)
  }, [channel])

  useLayoutEffect(() => {
    if (query)
      return restoreScroll(searchContent.current, scrollPositions.current.get(channel + ':' + query) ?? 0)
  }, [channel, query, searchSession?.version])

  useEffect(() => {
    const activeByUrl = new Map(active.map((source) => [source.url, source]))
    setSearchSession((session) => {
      if (!session) return session
      const nextSources = syncSources(session.sources, activeByUrl)
      const nextChannelSources = syncSources(session.channelSources, activeByUrl)
      if (nextSources === session.sources && nextChannelSources === session.channelSources) return session
      return { ...session, sources: nextSources, channelSources: nextChannelSources }
    })
  }, [active])

  function apply(next: Page, freshSearch = false) {
    dismiss()
    if (next.channel !== channel && content.current) {
      scrollPositions.current.set(channel, content.current.scrollTop)
    }
    if (!next.query || next.channel !== channel || next.query !== query || freshSearch) {
      if (query && searchContent.current && (next.channel !== channel || next.query !== query)) {
        const positions = scrollPositions.current
        const key = channel + ':' + query
        positions.delete(key)
        if (positions.size >= 32) positions.delete(positions.keys().next().value!)
        positions.set(key, searchContent.current.scrollTop)
      }
      setSearchSession((current) =>
        next.query
          ? {
              sources: active,
              channelSources: next.channel === channel ? (current?.channelSources ?? active) : active,
              version: (current?.version ?? 0) + 1,
            }
          : undefined,
      )
    }
    setText(next.panels.length ? '' : (next.query ?? ''))
    setRoute(next)
  }

  const restore = useEffectEvent((state: RouteState) => {
    const next = pageFrom(state)
    if (state.player && adapter?.back?.(next)) return
    if (playing) closePlayer()
    apply(next)
  })

  useLayoutEffect(() => {
    if (!adapter) return
    const initial = adapter.read()
    adapter.write({ ...pageFrom(initial), player: initial.player }, true)
    return adapter.subscribe(restore)
  }, [adapter])

  useLayoutEffect(() => {
    if (!adapter) return
    const current = adapter.read()
    if (playing) adapter.write({ ...current, player: true })
    else if (current.player) {
      const target = pageFrom(current)
      if (!adapter.back?.(target)) adapter.write(target, true)
    }
  }, [adapter, playing])

  function visit(next: Page, returning = false, freshSearch = false) {
    if (returning && adapter?.back?.(next)) return
    adapter?.write(next, returning)
    apply(next, freshSearch)
  }

  function submitSearch(term: string) {
    const next = term.trim()
    if (!next) return
    scrollByPage.current.clear()
    scrollPositions.current.delete(channel + ':' + next)
    visit({ channel, query: next, panels: [] }, false, true)
  }

  function navigate(next: string) {
    if (channels.includes(next)) {
      scrollByPage.current.clear()
      scrollPositions.current.delete(next)
      if (next === channel) content.current?.scrollTo({ top: 0 })
      if (page === next) {
        dismiss()
        setText('')
        return
      }
      visit({ channel: next, panels: [] })
    } else if (validPanel(next) && page !== next) {
      const index = panels.indexOf(next)
      if (index < 0) scrollByPage.current.delete(next)
      visit({ ...route, panels: index < 0 ? [...panels, next] : panels.slice(0, index + 1) }, index >= 0)
    } else dismiss()
  }

  function back() {
    if (panels.length) visit({ ...route, panels: panels.slice(0, -1) }, true)
    else if (query) visit({ channel, panels: [] }, true)
    else if (channel !== '精选') navigate('精选')
  }

  return {
    channel,
    searchSession,
    panels,
    page,
    previous,
    query,
    text,
    setText,
    content,
    searchContent,
    overlay,
    scrollByPage,
    navigate,
    back,
    submitSearch,
  }
}
