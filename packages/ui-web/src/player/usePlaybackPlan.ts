import { useEffect, useMemo, useRef, useState } from 'react'
import {
  availableFilms,
  episodeQueue,
  isCollection,
  isPlaylist,
  matchQualityHeight,
  qualityTier,
  readable,
  requiresLineResolutionKind,
  startEpisode,
  type Entry,
  type Film,
  type Route,
  type Source,
} from '@kuritv/core'
import { useRuntime } from '../runtime'

const BACKGROUND_PROBE_LIMIT = 6
const BACKGROUND_PROBE_CONCURRENCY = 2

export type PlaybackChoice = {
  index?: number
  manual?: number
  height?: number
  failed: string[]
}

export type ResolvedStreamChoice = {
  choice: PlaybackChoice
  route: Route
  url: string
}

type Selection = { choice: PlaybackChoice; routes: Route[]; route?: Route; error?: string }
type Resolution = { source: Film; film?: Film; error?: string }

function resolveRouteUrl(
  route: Route | undefined,
  height: number | undefined,
  streamHeights: (url: string) => readonly number[],
  streamVariant: (url: string, height: number) => string | undefined,
) {
  if (!route || !height) return route?.url
  const known = streamHeights(route.url)
  if (!known.length) {
    return route.height && qualityTier(route.height) === qualityTier(height) ? route.url : undefined
  }
  const matched = matchQualityHeight(known, height)
  return matched ? streamVariant(route.url, matched) : undefined
}

function matchesRouteHeight(
  route: Route,
  height: number | undefined,
  streamHeights: (url: string) => readonly number[],
  streamVariant: (url: string, height: number) => string | undefined,
) {
  return !height || Boolean(resolveRouteUrl(route, height, streamHeights, streamVariant))
}

type RoutePlan = {
  manual?: Route
  candidates: Route[]
  automatic: boolean
  direct?: Route
  refresh?: Route
}

function planRouteSelection(
  routes: Route[] | undefined,
  choice: PlaybackChoice,
  initial: Route | undefined,
  isCmsMulti: boolean,
  streamHeights: (url: string) => readonly number[],
  streamVariant: (url: string, height: number, mode?: 'fresh') => string | undefined,
): RoutePlan {
  const manual = choice.manual === undefined ? undefined : routes?.[choice.manual]
  const scope = manual ? [manual] : (routes ?? [])
  const candidates = scope.filter(
    (r) =>
      !choice.failed.includes(r.url) && matchesRouteHeight(r, choice.height, streamHeights, streamVariant),
  )
  const automatic = !manual && isCmsMulti
  const direct = automatic ? undefined : initial && candidates.includes(initial) ? initial : candidates[0]
  let refresh: Route | undefined
  if (direct && choice.height && isPlaylist(direct.url)) {
    const known = streamHeights(direct.url)
    const matched = known.length ? matchQualityHeight(known, choice.height) : undefined
    if (matched && !streamVariant(direct.url, matched, 'fresh')) refresh = direct
  }
  return { manual, candidates, automatic, direct, refresh }
}

async function resolvePlannedRoute(
  plan: RoutePlan,
  height: number | undefined,
  signal: AbortSignal,
  deps: {
    inspectStream: (url: string, signal: AbortSignal) => Promise<readonly number[]>
    selectStream: (
      urls: string[],
      signal: AbortSignal,
      heights?: ReadonlyMap<string, number>,
      targetHeight?: number,
    ) => Promise<string | undefined>
    streamHeights: (url: string) => readonly number[]
    streamVariant: (url: string, height: number) => string | undefined
  },
): Promise<Route | undefined> {
  if (plan.refresh) {
    await deps.inspectStream(plan.refresh.url, signal)
    return signal.aborted ? undefined : plan.refresh
  }
  if (plan.automatic) {
    const hints = new Map(plan.candidates.filter((r) => r.height).map((r) => [r.url, r.height!]))
    const picked = await deps.selectStream(
      plan.candidates.map((r) => r.url),
      signal,
      hints,
      height,
    )
    if (signal.aborted) return undefined
    const matched = picked ? plan.candidates.find((r) => r.url === picked) : undefined
    return (
      matched ??
      plan.candidates.find((r) => matchesRouteHeight(r, height, deps.streamHeights, deps.streamVariant))
    )
  }
  return plan.direct
}

export function usePlaybackPlan(group: Film[], entry: Entry | undefined, sources: Source[]) {
  const { resolveLines, selectStream, inspectStream, streamHeights, streamVariant, invalidateStream } =
    useRuntime()
  const [choice, setChoice] = useState<PlaybackChoice>({ failed: [] })
  const [selection, setSelection] = useState<Selection>()
  const [resolution, setResolution] = useState<Resolution>()
  const available = useMemo(() => availableFilms(group, sources), [group, sources])
  const main = available[0]
  const resolved = resolution?.source === main ? resolution : undefined
  const episodes = useMemo(() => {
    if (!available.length) return []
    const list = resolved?.film ? [resolved.film, ...available.slice(1)] : available
    const collection =
      !!entry && entry.film.lines[entry.line] && isCollection(entry.film, entry.film.lines[entry.line])
    const primary = episodeQueue(list, collection)
    return primary.length || !collection ? primary : episodeQueue(list, false)
  }, [available, resolved, entry])
  const initial = useMemo(() => startEpisode(episodes, entry), [entry, episodes])
  const initialIndex = initial ? episodes.findIndex((e) => e.routes.includes(initial)) : -1
  const resumed = !!entry && initialIndex >= 0
  const index = choice.index ?? (initialIndex >= 0 ? initialIndex : episodes.length ? 0 : -1)
  const current = episodes[index]
  const pending =
    !current &&
    !resolved &&
    main &&
    !main.lines.some((line) => line.episodes.length) &&
    requiresLineResolutionKind(main.source.kind)
      ? main
      : undefined
  useEffect(() => {
    if (!pending) return
    const controller = new AbortController()
    resolveLines(pending, controller.signal)
      .then((lines) => {
        if (controller.signal.aborted) return
        if (!lines.some((line) => line.episodes.length)) throw Error('没有可播放的内容')
        setResolution({ source: pending, film: { ...pending, lines } })
      })
      .catch((e) => {
        if (!controller.signal.aborted) setResolution({ source: pending, error: readable(e) })
      })
    return () => controller.abort()
  }, [pending, resolveLines])

  const routes = current?.routes
  const isCmsMulti = !!routes && routes.length > 1 && routes[0].film.source.kind === 'cms'
  const routePlan = useMemo(
    () => planRouteSelection(routes, choice, initial, isCmsMulti, streamHeights, streamVariant),
    [routes, choice, initial, isCmsMulti, streamHeights, streamVariant],
  )
  const { manual, candidates, automatic, direct, refresh } = routePlan
  const result = selection?.choice === choice && selection.routes === routes ? selection : undefined
  const route = refresh ? result?.route : (direct ?? result?.route)
  useEffect(() => {
    if ((!automatic && !refresh) || !routes || !candidates.length) return
    if (selection?.choice === choice && selection.routes === routes && selection.route) return
    const controller = new AbortController()
    resolvePlannedRoute(routePlan, choice.height, controller.signal, {
      inspectStream,
      selectStream,
      streamHeights,
      streamVariant,
    })
      .then((picked) => {
        if (!controller.signal.aborted) setSelection({ choice, routes, route: picked })
      })
      .catch((e) => {
        if (!controller.signal.aborted) setSelection({ choice, routes, error: readable(e) })
      })
    return () => controller.abort()
  }, [choice, routes, routePlan, candidates.length, automatic, refresh, inspectStream, selectStream, streamHeights, streamVariant])

  const [probeTick, setProbeTick] = useState(0)
  const probedRef = useRef<{ routes?: Route[]; urls: Set<string> }>({ urls: new Set() })

  useEffect(() => {
    if (isCmsMulti) return
    if (
      !direct ||
      !isPlaylist(direct.url) ||
      !/^https?:/i.test(direct.url) ||
      streamHeights(direct.url).length
    )
      return
    const controller = new AbortController()
    inspectStream(direct.url, controller.signal)
      .then(() => {
        if (!controller.signal.aborted) setProbeTick((n) => n + 1)
      })
      .catch((e) => {
        if (!controller.signal.aborted) console.warn('无法读取画质信息', readable(e))
      })
    return () => controller.abort()
  }, [direct, isCmsMulti, inspectStream, streamHeights])

  useEffect(() => {
    if (!isCmsMulti || !routes || !route) return
    if (probedRef.current.routes !== routes) {
      probedRef.current = { routes, urls: new Set() }
    }
    const probed = probedRef.current.urls
    const queue: Route[] = []
    const queuedUrls = new Set<string>()
    for (const candidate of routes.slice(0, BACKGROUND_PROBE_LIMIT)) {
      const targetUrl = candidate.url
      if (
        !/^https?:/i.test(targetUrl) ||
        choice.failed.includes(targetUrl) ||
        queuedUrls.has(targetUrl) ||
        probed.has(targetUrl) ||
        streamHeights(targetUrl).length
      )
        continue
      if (targetUrl === route.url && !isPlaylist(targetUrl)) continue
      if (!isPlaylist(targetUrl) && candidate.height) continue
      queuedUrls.add(targetUrl)
      queue.push(candidate)
    }
    if (!queue.length) return

    const controller = new AbortController()
    const { signal } = controller
    let cursor = 0
    const activeUrl = route.url

    async function probeCandidate(candidate: Route) {
      const targetUrl = candidate.url
      if (signal.aborted || streamHeights(targetUrl).length) return
      let playlistChecked = false
      try {
        if (isPlaylist(targetUrl)) {
          try {
            const found = await inspectStream(targetUrl, signal)
            playlistChecked = true
            if (signal.aborted) return
            if (found.length || streamHeights(targetUrl).length) {
              setProbeTick((n) => n + 1)
              return
            }
          } catch {
            return
          }
        }
        if (signal.aborted || targetUrl === activeUrl) return
        if (isPlaylist(targetUrl) && !playlistChecked) return
        try {
          await selectStream([targetUrl], signal)
          if (!signal.aborted && streamHeights(targetUrl).length) {
            setProbeTick((n) => n + 1)
          }
        } catch {}
      } finally {
        if (!signal.aborted) probed.add(targetUrl)
      }
    }

    async function worker() {
      while (!signal.aborted && cursor < queue.length) {
        const next = queue[cursor++]
        await probeCandidate(next)
      }
    }

    const workers = Math.min(BACKGROUND_PROBE_CONCURRENCY, queue.length)
    for (let i = 0; i < workers; i++) void worker()

    return () => controller.abort()
  }, [isCmsMulti, routes, route, choice.failed, inspectStream, selectStream, streamHeights])

  const heights = useMemo(() => {
    const levels = new Set<number>()
    for (const r of manual ? [manual] : (routes ?? [])) {
      const known = streamHeights(r.url)
      if (known.length) {
        for (const height of known) if (streamVariant(r.url, height)) levels.add(height)
      } else if (r.height) levels.add(r.height)
    }
    return [...levels].sort((a, b) => b - a)
  }, [routes, manual, result, streamHeights, streamVariant, probeTick])

  const routeHeights = useMemo(() => {
    const map = new Map<string, number>()
    for (const r of routes ?? []) {
      const known = streamHeights(r.url)
      const best = known[0] ?? r.height
      if (best) map.set(r.url, best)
    }
    return map
  }, [routes, result, streamHeights, probeTick])

  const activeRouteHeight = useMemo(() => {
    if (!route) return undefined
    const known = streamHeights(route.url)
    if (known.length === 1) return known[0]
    if (!known.length) return route.height
    return undefined
  }, [route, result, streamHeights, probeTick])

  const url = useMemo(
    () => resolveRouteUrl(route, choice.height, streamHeights, streamVariant),
    [route, choice.height, streamHeights, streamVariant],
  )

  let error = result?.error ?? ''
  if (!current && !pending)
    error = resolved?.error || (episodes.length ? '未找到对应的集数，请重新选择' : '没有可用的播放线路')
  else if (!error && current && !url && (!candidates.length || result || route))
    error = choice.height
      ? '当前画质暂时无法播放，请切换画质'
      : routes && routes.length > 1
        ? '暂时无法播放，请重试或切换片源'
        : '暂时无法播放，请重试'
  function recover() {
    if (!route || manual || choice.failed.length >= 3 || !candidates.some((r) => r.url !== route.url))
      return false
    setChoice({ ...choice, failed: [...choice.failed, route.url] })
    return true
  }

  async function resolveChoice(
    kind: 'lines' | 'quality',
    value: number | undefined,
    signal: AbortSignal,
  ): Promise<ResolvedStreamChoice | null> {
    if (!routes?.length || signal.aborted) return null
    const nextChoice: PlaybackChoice =
      kind === 'lines'
        ? { index, manual: value, failed: [] }
        : { index, manual: choice.manual, height: value, failed: [] }
    if (nextChoice.manual !== undefined && !routes[nextChoice.manual]) return null
    const nextPlan = planRouteSelection(routes, nextChoice, initial, isCmsMulti, streamHeights, streamVariant)
    if (!nextPlan.candidates.length) return null
    const nextRoute = await resolvePlannedRoute(nextPlan, nextChoice.height, signal, {
      inspectStream,
      selectStream,
      streamHeights,
      streamVariant,
    })
    if (!nextRoute || signal.aborted) return null
    const nextUrl = resolveRouteUrl(nextRoute, nextChoice.height, streamHeights, streamVariant)
    if (!nextUrl) return null
    return { choice: nextChoice, route: nextRoute, url: nextUrl }
  }

  function commitChoice(resolved: ResolvedStreamChoice) {
    setChoice(resolved.choice)
    if (routes) setSelection({ choice: resolved.choice, routes, route: resolved.route })
  }

  return {
    episodes,
    index,
    resumed,
    current,
    route,
    url,
    error,
    heights,
    routeHeights,
    activeRouteHeight,
    choice,
    recover,
    resolveChoice,
    commitChoice,
    change: (index: number) => setChoice({ index, failed: [] }),
    quality: (height?: number) => setChoice({ index, manual: choice.manual, height, failed: [] }),
    line: (manual?: number) => setChoice({ index, manual, failed: [] }),
    retry: () => {
      if (resolved?.error) setResolution(undefined)
      if (route && choice.height && isPlaylist(route.url)) invalidateStream(route.url)
      setChoice({ ...choice, failed: [] })
    },
  }
}
