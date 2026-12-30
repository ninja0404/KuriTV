import { featuredSourceRank } from './sources'
import type { Film, Source } from './model'
import { filmId, rawFeatureKind } from './films'

export type FeaturedKind = 'tv' | 'movie'
type Subject = { id: string; title: string; rate: number }
export type FeaturedPick = { kind: FeaturedKind; rate: number; group: Film[] }
export type FeaturedResult = { picks: FeaturedPick[]; error: string }

const PER_KIND_TARGET = 6
const TOTAL_TARGET = PER_KIND_TARGET * 2
const WORKERS_PER_KIND = 3
const SOURCES_PER_SUBJECT = 2
const MAX_REQUESTS_PER_KIND = 24
const REQUEST_TIMEOUT_MS = 3800
const TOTAL_TIMEOUT_MS = 16000
const INITIAL_BATCH_SIZE = 6
const INITIAL_BATCH_MIN = 2
const INITIAL_BATCH_WINDOW_MS = 800
const FOLLOWUP_BATCH_STEP = 2

const invalidMedia =
  /解说|预告|先导片|花絮|片花|宣传片|抢先|尝鲜|枪版|枪录|(?:^|[^a-z])(?:hd)?(?:tc|ts|cam)(?:$|[^a-z])/i
const excludedRawKind = /综艺|真人秀|短剧|微短|短片|动画|动漫|漫剧|国漫|卡通|纪录片/i
const mainlandArea = /^(?:中国)?(?:大陆|内地)$/
const mediaUrl = /^https?:\/\/[^/\s]+\/[^\s]*\.(?:mp4|m3u8|mov|m4v|webm)(?:[?#]|$)/i

function qualified(row: Subject) {
  return (
    /^[1-9]\d*$/.test(row.id) &&
    !!row.title.trim() &&
    Number.isFinite(row.rate) &&
    row.rate >= 7.5 &&
    row.rate <= 10
  )
}

function matchesKind(kind: FeaturedKind, film: Film) {
  const { canonical } = film
  if (canonical) {
    if (canonical.contentClass !== 'feature') return false
    if (kind === 'movie') {
      return (
        canonical.primaryKind === 'movie' ||
        (canonical.primaryKind === 'anime' && canonical.secondaryKinds.includes('movie'))
      )
    }
    if (canonical.primaryKind !== 'tv') return false
    if (canonical.regions?.length) return canonical.regions.some((region) => mainlandArea.test(region))
    return !film.area?.trim() || mainlandArea.test(film.area.trim())
  }
  return (
    rawFeatureKind(film.genre) === kind && (kind === 'movie' || mainlandArea.test(film.area?.trim() ?? ''))
  )
}

function excludedFilm(film: Film) {
  if (film.canonical) return invalidMedia.test([film.tags, film.note].join(' '))
  const text = [film.title, film.tags, film.note].join(' ')
  return invalidMedia.test(text) || excludedRawKind.test(text)
}

export function featuredFilms(kind: FeaturedKind, row: Subject, films: readonly Film[]): Film[] {
  if (!qualified(row)) return []
  const seen = new Set<string>()
  const group: Film[] = []
  for (const film of films) {
    if (film.source.kind !== 'cms' || film.douban !== row.id || seen.has(filmId(film))) continue
    if (!matchesKind(kind, film)) continue
    if (excludedFilm(film)) continue
    const lines = film.lines
      .filter((line) => !invalidMedia.test(line.name))
      .map((line) => ({
        ...line,
        episodes: line.episodes.filter(
          (episode) => !invalidMedia.test(episode.name) && mediaUrl.test(episode.url),
        ),
      }))
      .filter((line) => line.episodes.length)
    if (!lines.length) continue
    seen.add(filmId(film))
    group.push({ ...film, lines })
  }
  return group
}

async function request<T>(signal: AbortSignal, deadline: number, load: (signal: AbortSignal) => Promise<T>) {
  const remaining = deadline - Date.now()
  if (signal.aborted || remaining <= 0) throw new DOMException('请求超时', 'AbortError')
  const controller = new AbortController()
  const abort = () => controller.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(abort, Math.min(REQUEST_TIMEOUT_MS, remaining))
  try {
    return await load(controller.signal)
  } finally {
    signal.removeEventListener('abort', abort)
    clearTimeout(timer)
  }
}

type ChartSource = {
  api(path: string, body: undefined, signal: AbortSignal): Promise<Subject[]>
  searchSource(
    source: Source,
    query: string,
    page: number,
    category: undefined,
    signal: AbortSignal,
  ): Promise<Film[]>
}

export function createFeaturedLoader({ api, searchSource }: ChartSource) {
  const charts = new Map<FeaturedKind, { rows: Subject[]; until: number }>()
  async function loadFeatured(
    sources: Source[],
    signal: AbortSignal,
    publish: (picks: FeaturedPick[]) => void,
    retained: FeaturedPick[] = [],
  ): Promise<FeaturedResult> {
    const cms = sources
      .filter((s) => s.kind === 'cms')
      .sort((a, b) => featuredSourceRank(a) - featuredSourceRank(b))
    if (!cms.length) return { picks: [], error: '请先启用点播片源' }

    const deadline = Date.now() + TOTAL_TIMEOUT_MS
    const published: FeaturedPick[] = [...retained]
    const pickedIds = new Set(retained.map((p) => p.group[0].douban).filter(Boolean) as string[])
    const pending: Record<FeaturedKind, { order: number; pick: FeaturedPick }[]> = { tv: [], movie: [] }
    const finished: Record<FeaturedKind, boolean> = { tv: false, movie: false }
    const failed = new Set<string>()
    const errors: string[] = []

    let hasPublishedInitial = published.length > 0
    let initialWindowElapsed = false
    let initialTimer: ReturnType<typeof setTimeout> | undefined

    const clearInitialTimer = () => {
      if (initialTimer !== undefined) {
        clearTimeout(initialTimer)
        initialTimer = undefined
      }
    }

    function drainInterleaved(tvTake: number, movieTake: number): FeaturedPick[] {
      pending.tv.sort((a, b) => a.order - b.order)
      pending.movie.sort((a, b) => a.order - b.order)
      const tvQueue = pending.tv.splice(0, tvTake).map((item) => item.pick)
      const movieQueue = pending.movie.splice(0, movieTake).map((item) => item.pick)
      const added: FeaturedPick[] = []
      let nextKind: FeaturedKind = published.at(-1)?.kind === 'tv' ? 'movie' : 'tv'
      while (tvQueue.length || movieQueue.length) {
        const primary = nextKind === 'tv' ? tvQueue : movieQueue
        const fallback = nextKind === 'tv' ? movieQueue : tvQueue
        const pick = primary.length ? primary.shift()! : fallback.shift()!
        added.push(pick)
        nextKind = pick.kind === 'tv' ? 'movie' : 'tv'
      }
      return added
    }

    function flush(force = false) {
      if (signal.aborted) return
      const allowExtraTv = force || finished.movie || (!hasPublishedInitial && initialWindowElapsed)
      const allowExtraMovie = force || finished.tv || (!hasPublishedInitial && initialWindowElapsed)
      const tvTake = allowExtraTv ? pending.tv.length : Math.min(pending.tv.length, pending.movie.length)
      const movieTake = allowExtraMovie
        ? pending.movie.length
        : Math.min(pending.movie.length, pending.tv.length)
      const drainable = tvTake + movieTake
      if (!drainable) return
      if (!force) {
        if (!hasPublishedInitial) {
          const ready =
            drainable >= INITIAL_BATCH_SIZE || (initialWindowElapsed && drainable >= INITIAL_BATCH_MIN)
          if (!ready) return
        } else if (drainable < FOLLOWUP_BATCH_STEP) {
          return
        }
      }
      clearInitialTimer()
      hasPublishedInitial = true
      const added = drainInterleaved(tvTake, movieTake)
      if (!added.length) return
      published.push(...added)
      publish([...published])
    }

    const onAbort = () => clearInitialTimer()
    signal.addEventListener('abort', onAbort, { once: true })
    if (!hasPublishedInitial && !signal.aborted) {
      initialTimer = setTimeout(() => {
        initialTimer = undefined
        initialWindowElapsed = true
        flush()
      }, INITIAL_BATCH_WINDOW_MS)
    }

    async function collect(kind: FeaturedKind) {
      const label = kind === 'tv' ? '国产剧' : '电影'
      let count = published.filter((p) => p.kind === kind).length
      try {
        if (signal.aborted || count >= PER_KIND_TARGET) return
        let chart = charts.get(kind)
        if (!chart || chart.until <= Date.now()) {
          try {
            const rows = await request(signal, deadline, (s) => api('charts/' + kind, undefined, s))
            if (signal.aborted) return
            if (!Array.isArray(rows) || !rows.length) throw Error()
            chart = { rows: rows.filter(qualified), until: Date.now() + 15 * 60_000 }
            charts.set(kind, chart)
          } catch {
            if (!signal.aborted) errors.push(label + '热榜加载失败')
            return
          }
        }

        const queuedIds = new Set<string>()
        const queue: { row: Subject; order: number }[] = []
        for (const row of chart.rows) {
          if (queuedIds.has(row.id) || pickedIds.has(row.id)) continue
          queuedIds.add(row.id)
          queue.push({ row, order: queue.length })
        }

        let cursor = 0
        let budget = MAX_REQUESTS_PER_KIND
        let attempts = 0

        async function worker() {
          while (!signal.aborted && count < PER_KIND_TARGET && budget > 0 && Date.now() < deadline) {
            const item = queue[cursor++]
            if (!item) break
            const { row, order } = item
            if (pickedIds.has(row.id)) continue
            const pool = cms.filter((s) => !failed.has(s.url))
            if (!pool.length) break
            const fanout = Math.min(SOURCES_PER_SUBJECT, pool.length, budget)
            if (fanout <= 0) break
            budget -= fanout
            const spread = Math.min(pool.length, 4)
            const start = kind === 'movie' ? Math.min(2, pool.length - 1) : 0
            const offset = (attempts++ + start) % spread
            const targets: Source[] = []
            for (let i = 0; i < fanout; i++) {
              targets.push(pool[(offset + i) % pool.length])
            }

            const responses = await Promise.all(
              targets.map(async (source) => {
                try {
                  const films = await request(signal, deadline, (s) =>
                    searchSource(source, row.title, 1, undefined, s),
                  )
                  if (!Array.isArray(films)) throw Error()
                  return films
                } catch {
                  if (!signal.aborted) failed.add(source.url)
                  return [] as Film[]
                }
              }),
            )
            if (signal.aborted) return

            const group = featuredFilms(kind, row, responses.flat())
            if (group.length && count < PER_KIND_TARGET && !pickedIds.has(row.id)) {
              pickedIds.add(row.id)
              count++
              pending[kind].push({ order, pick: { kind, rate: row.rate, group } })
              flush()
            }
          }
        }

        const workerCount = Math.min(WORKERS_PER_KIND, queue.length)
        await Promise.all(Array.from({ length: workerCount }, () => worker()))
        if (!signal.aborted && count < PER_KIND_TARGET && Date.now() >= deadline) {
          errors.push(label + '检索超时')
        }
      } finally {
        finished[kind] = true
        flush()
      }
    }

    try {
      await Promise.all([collect('tv'), collect('movie')])
      flush(true)
    } finally {
      clearInitialTimer()
      signal.removeEventListener('abort', onAbort)
    }

    if (failed.size && published.length < TOTAL_TARGET) errors.push(failed.size + ' 个片源检索失败')
    return {
      picks: published,
      error: errors.join('，') || (published.length ? '' : '启用的片源中暂无符合条件的热门影视'),
    }
  }
  loadFeatured.clear = () => charts.clear()
  return loadFeatured
}
