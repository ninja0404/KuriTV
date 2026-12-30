import { defaultDownloadLimit, isValidDownloadLimit, maxDownloadLimit, type DownloadLimit } from './downloads'
import {
  formatQualityLabel,
  formatQualityShort,
  groupQualityTiers,
  matchQualityHeight,
  parseQualityHeight,
  qualityTier,
  type QualityTierOption,
} from './quality'
import { isPlaylist, playlistLines, playlistTarget } from './recovery'
import { videoHeight } from './videoHeight'

export {
  formatQualityLabel,
  formatQualityShort,
  groupQualityTiers,
  matchQualityHeight,
  parseQualityHeight,
  qualityTier,
  type QualityTierOption,
}

const sampleSize = 128 * 1024
type Level = { url: string; height: number; bitrate: number }
type Sample = { height: number; speed: number; latency: number }
type Score = { sampled: boolean; height: number; speed: number; latency: number }
type Reading = {
  until: number
  levels: Level[]
  separate: boolean
  blocked: boolean
  first?: string
  segment?: string
  sample?: Sample
}
type Download = { url: string; height?: number }

export type RouteDisplayInfo = {
  sourceName: string
  lineName?: string
  qualityLabel?: string
  fullLabel: string
}

export function formatRouteDisplayList(
  items: readonly { sourceName?: string; lineName?: string; height?: number }[],
): RouteDisplayInfo[] {
  const sourceCounts = new Map<string, number>()
  const normalized = items.map((item) => {
    const sourceName = item.sourceName?.trim() || '未知片源'
    const rawLine = item.lineName?.trim() || ''
    const qualityLabel = item.height && item.height > 0 ? formatQualityShort(item.height) : undefined
    sourceCounts.set(sourceName, (sourceCounts.get(sourceName) ?? 0) + 1)
    return { sourceName, rawLine, qualityLabel }
  })

  const lineCountsBySource = new Map<string, Map<string, number>>()
  const qualityCountsBySource = new Map<string, Map<string, number>>()
  for (const item of normalized) {
    if ((sourceCounts.get(item.sourceName) ?? 0) <= 1) continue
    const lineMap = lineCountsBySource.get(item.sourceName) ?? new Map<string, number>()
    if (item.rawLine) lineMap.set(item.rawLine, (lineMap.get(item.rawLine) ?? 0) + 1)
    lineCountsBySource.set(item.sourceName, lineMap)

    const qualityMap = qualityCountsBySource.get(item.sourceName) ?? new Map<string, number>()
    const qKey = item.qualityLabel ?? ''
    qualityMap.set(qKey, (qualityMap.get(qKey) ?? 0) + 1)
    qualityCountsBySource.set(item.sourceName, qualityMap)
  }

  const seenPerSource = new Map<string, number>()
  return normalized.map(({ sourceName, rawLine, qualityLabel }) => {
    const total = sourceCounts.get(sourceName) ?? 1
    let lineName: string | undefined
    if (total > 1) {
      const ordinal = (seenPerSource.get(sourceName) ?? 0) + 1
      seenPerSource.set(sourceName, ordinal)
      const lineMap = lineCountsBySource.get(sourceName)
      const qualityMap = qualityCountsBySource.get(sourceName)
      const parsedFromLine = rawLine ? parseQualityHeight(rawLine) : undefined
      const lineDuplicatesQuality =
        !!qualityLabel && !!parsedFromLine && formatQualityShort(parsedFromLine) === qualityLabel
      const qualityDistinguishes = !!qualityLabel && (qualityMap?.get(qualityLabel) ?? 0) === 1
      const lineUnique = !!rawLine && rawLine !== sourceName && (lineMap?.get(rawLine) ?? 0) === 1

      if (lineDuplicatesQuality && qualityDistinguishes) {
        lineName = undefined
      } else if (lineUnique && !lineDuplicatesQuality) {
        lineName = rawLine
      } else if (!qualityDistinguishes) {
        lineName = '线路 ' + ordinal
      }
    }
    const fullLabel = [sourceName, lineName, qualityLabel].filter(Boolean).join(' · ')
    return { sourceName, lineName, qualityLabel, fullLabel }
  })
}

function matchesTarget(height: number, target?: number) {
  if (!target) return true
  return height === target || (height > 0 && qualityTier(height) === qualityTier(target))
}

function emptyReading(): Reading {
  return { until: Date.now() + 20000, levels: [], separate: false, blocked: false }
}

async function timed<T>(signal: AbortSignal, ms: number, task: (active: AbortSignal) => Promise<T>) {
  if (signal.aborted) return
  const probe = new AbortController()
  const abort = () => probe.abort()
  signal.addEventListener('abort', abort, { once: true })
  const timeout = setTimeout(abort, ms)
  const cancelled = new Promise<undefined>((resolve) =>
    probe.signal.addEventListener('abort', () => resolve(undefined), { once: true }),
  )
  try {
    const result = await Promise.race([task(probe.signal), cancelled])
    if (!probe.signal.aborted) return result
  } catch {
    return
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', abort)
  }
}

function variants(lines: string[]) {
  const levels: Level[] = []
  let info = ''
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) info = line.slice(18)
    if (!info || !line || line.startsWith('#')) continue
    const url = playlistTarget(line)
    const height = Number(info.match(/(?:^|,)RESOLUTION=\d+x(\d+)/)?.[1] ?? 0)
    const bitrate = Number(
      info.match(/(?:^|,)BANDWIDTH=(\d+)/)?.[1] ?? info.match(/AVERAGE-BANDWIDTH=(\d+)/)?.[1] ?? 0,
    )
    if (url) levels.push({ url, height, bitrate })
    info = ''
  }
  return levels.sort((a, b) => b.height - a.height || b.bitrate - a.bitrate)
}

function rank(reading: Reading, sample: Sample, target?: number): Score {
  const levels = reading.levels.length ? reading.levels : [{ height: sample.height, bitrate: 0 }]
  const exact = target ? levels.filter((level) => level.height === target) : levels
  const available = exact.length ? exact : levels.filter((level) => matchesTarget(level.height, target))
  const fits = available.find(
    ({ height, bitrate }) => (bitrate || 2_000_000 * (height / 720) ** 2) <= sample.speed * 0.8,
  )
  return { sampled: true, height: fits?.height ?? -1, speed: sample.speed, latency: sample.latency }
}

export function createStreamSelector(media: (url: string) => string, credentials?: RequestCredentials) {
  const cache = new Map<string, Reading>()
  function remember(url: string, reading: Reading) {
    cache.delete(url)
    if (cache.size >= 24) {
      const oldest = [...cache].find(([, entry]) => !entry.sample)?.[0] ?? cache.keys().next().value!
      cache.delete(oldest)
    }
    cache.set(url, reading)
  }

  const options = (signal: AbortSignal): RequestInit => ({
    credentials,
    signal,
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
  })

  async function manifest(url: string, signal: AbortSignal, complete = false) {
    const cached = cache.get(url)
    if (
      cached &&
      cached.until > Date.now() &&
      (cached.levels.length || (!complete && cached.first) || cached.segment)
    )
      return cached
    const response = await fetch(media(url), options(signal))
    if (!response.ok || signal.aborted || Number(response.headers.get('Content-Length')) > 16 * 1024 * 1024) {
      await response.body?.cancel()
      return
    }
    const lines = complete ? (await response.text()).trim().split(/\r?\n/) : await playlistLines(response)
    if (signal.aborted || lines?.[0] !== '#EXTM3U') return
    const levels = variants(lines)
    const separate = lines.some((line) =>
      /^#EXT-X-(?:MEDIA:|SESSION-KEY:|DEFINE:|CONTENT-STEERING:)|(?:,|:)(?:AUDIO|SUBTITLES)=/.test(line),
    )
    const blocked = lines.some(
      (line) =>
        /^#EXT-X-(?:KEY:|BYTERANGE:|I-FRAMES-ONLY|PART:|PRELOAD-HINT:|GAP|SKIP:|PLAYLIST-TYPE:(?:EVENT|LIVE))/.test(
          line,
        ) ||
        (line.startsWith('#EXT-X-MAP:') && line.includes('BYTERANGE')),
    )
    const first = playlistTarget(lines.find((line) => line && !line.startsWith('#')))
    const reading: Reading = { ...emptyReading(), levels, separate, blocked, first }
    if (cached && cached.until > Date.now() && cached.first === first) reading.sample = cached.sample
    if (
      complete &&
      first &&
      !isPlaylist(first) &&
      lines.includes('#EXT-X-ENDLIST') &&
      lines.some((line) => line.startsWith('#EXTINF:'))
    )
      reading.segment = first
    remember(url, reading)
    return reading
  }

  async function sample(
    path: string,
    signal: AbortSignal,
    height: number,
    started = performance.now(),
    onReject?: () => void,
  ) {
    const begin = performance.now()
    const result = await fetch(media(path), {
      ...options(signal),
      headers: { Range: 'bytes=0-' + (sampleSize - 1) },
    })
    if (result.status === 408 || result.status === 416 || result.status === 504) {
      await result.body?.cancel().catch(() => {})
      return
    }
    if (!result.ok || /text\/|json|mpegurl|image\//i.test(result.headers.get('Content-Type') ?? '')) {
      await result.body?.cancel().catch(() => {})
      onReject?.()
      return
    }
    const reader = result.body?.getReader()
    if (!reader) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => {
      void reader.cancel().catch(() => {})
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const header = height ? undefined : new Uint8Array(sampleSize)
      let count = 0
      let latency = 0
      while (count < sampleSize && !signal.aborted) {
        const { value, done } = await reader.read()
        if (done) break
        if (!value.length) continue
        if (!count) {
          if (
            /^\s*(?:<!doctype|<html|<\?xml|#EXTM3U|\{\s*")/i.test(
              new TextDecoder().decode(value.subarray(0, 32)),
            )
          ) {
            onReject?.()
            return
          }
          latency = performance.now() - started
          timer = setTimeout(cancel, 300)
        }
        header?.set(value.subarray(0, sampleSize - count), count)
        count += Math.min(value.length, sampleSize - count)
        if (latency >= 1300) break
      }
      if (!count && !signal.aborted) {
        onReject?.()
        return
      }
      if (!count || signal.aborted) return
      return {
        speed: (count * 8000) / Math.max(1, performance.now() - begin),
        latency,
        height: header ? (videoHeight(header.subarray(0, count)) ?? 0) : height,
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  }

  async function measure(
    url: string,
    signal: AbortSignal,
    hint = 0,
    target?: number,
    onFallback?: (score?: Score) => void,
  ): Promise<Score | undefined> {
    const hit = cache.get(url)
    if (hit?.sample && hit.until > Date.now() && (!target || matchesTarget(hit.sample.height, target)))
      return rank(hit, hit.sample, target)
    const started = performance.now()
    let reading = emptyReading()
    let chosen: Level | undefined
    let height = hint
    let path = url
    let playlist = isPlaylist(url)
    let parsedManifest = false
    let blocked = false
    for (let depth = 0; playlist; depth++) {
      if (depth >= 3 || signal.aborted) return
      const info = await manifest(path, signal)
      if (!info) return
      parsedManifest = true
      if (info.blocked) blocked = true
      if (!depth || info.levels.length) reading = info
      if (info.levels.length) {
        chosen = target
          ? (info.levels.find((level) => level.height === target) ??
            info.levels.find((level) => matchesTarget(level.height, target)))
          : info.levels[0]
        if (!chosen) return
        height = chosen.height || hint
        path = chosen.url
      } else {
        if (!info.first) return
        path = info.first
        playlist = isPlaylist(path)
      }
    }
    const knownHeight = height || hit?.sample?.height || 0
    if (signal.aborted || (target && (!knownHeight || !matchesTarget(knownHeight, target)))) return
    let fallback: Score | undefined
    if (parsedManifest && !blocked) {
      fallback = { sampled: false, height: knownHeight, speed: 0, latency: performance.now() - started }
      onFallback?.(fallback)
    }
    const measured = await sample(path, signal, height, started, () => {
      fallback = undefined
      onFallback?.(undefined)
    })
    if (!measured) return signal.aborted ? undefined : fallback
    onFallback?.(undefined)
    if (signal.aborted) return
    if (chosen && !chosen.height) chosen.height = measured.height
    reading.sample = measured
    remember(url, reading)
    if (target && !matchesTarget(measured.height, target)) return
    return rank(reading, reading.sample, target)
  }

  async function selectStream(
    urls: string[],
    signal: AbortSignal,
    heights?: ReadonlyMap<string, number>,
    target?: number,
  ) {
    if (signal.aborted) return
    const candidates = [...new Set(urls)].filter((url) => /^https?:\/\//i.test(url))
    if (target) {
      const matches = (url: string) => {
        const hint = heights?.get(url)
        return (!!hint && matchesTarget(hint, target)) || !!matchQualityHeight(streamHeights(url), target)
      }
      candidates.sort((a, b) => Number(matches(b)) - Number(matches(a)))
    }
    candidates.splice(6)
    const todo = candidates.entries()
    const probeTimeout = candidates.length > 3 ? 3200 : 4500
    const results: (Score & { index: number })[] = []
    const group = new AbortController()
    const stop = () => group.abort()
    signal.addEventListener('abort', stop, { once: true })
    const deadline = setTimeout(stop, 5000)
    let grace: ReturnType<typeof setTimeout> | undefined
    async function worker() {
      for (const [index, url] of todo) {
        if (group.signal.aborted) return
        let fallback: Score | undefined
        const score = await timed(group.signal, probeTimeout, (active) =>
          measure(url, active, heights?.get(url), target, (candidate) => {
            fallback = candidate
          }),
        )
        const picked = score ?? (signal.aborted ? undefined : fallback)
        if (!picked || signal.aborted) continue
        results.push({ ...picked, index })
        if (picked.sampled) grace ??= setTimeout(stop, 550)
      }
    }
    try {
      await Promise.all([worker(), worker(), worker()])
      results.sort(
        (a, b) =>
          Number(b.sampled) - Number(a.sampled) ||
          b.height - a.height ||
          b.speed - a.speed ||
          a.latency - b.latency ||
          a.index - b.index,
      )
      if (!signal.aborted && results.length) return candidates[results[0].index]
    } finally {
      clearTimeout(deadline)
      clearTimeout(grace)
      signal.removeEventListener('abort', stop)
    }
  }

  let active = 0
  let limit = defaultDownloadLimit
  const waiting = new Set<() => void>()
  function dispatch() {
    while (active < limit && waiting.size) waiting.values().next().value!()
  }
  function setDownloadLimit(value: DownloadLimit) {
    if (!isValidDownloadLimit(value)) return
    limit = value ?? maxDownloadLimit
    dispatch()
  }
  function downloadProbe<T>(signal: AbortSignal, run: (active: AbortSignal) => Promise<T>) {
    return new Promise<T | undefined>((resolve) => {
      const cancel = () => {
        waiting.delete(start)
        resolve(undefined)
      }
      const start = () => {
        waiting.delete(start)
        signal.removeEventListener('abort', cancel)
        active++
        void timed(signal, 4000, run).then((result) => {
          active--
          dispatch()
          resolve(result)
        })
      }
      if (signal.aborted) resolve(undefined)
      else if (active < limit) start()
      else {
        waiting.add(start)
        signal.addEventListener('abort', cancel, { once: true })
      }
    })
  }

  async function inspectStream(url: string, signal: AbortSignal): Promise<readonly number[]> {
    if (!/^https?:\/\//i.test(url) || signal.aborted) return []
    if (!isPlaylist(url)) return streamHeights(url)
    const info = await timed(signal, 4000, (active) => manifest(url, active))
    if (signal.aborted) return []
    if (!info) throw Error('无法读取播放清单')
    if (info.separate || info.blocked) return []
    return info.levels.length
      ? knownHeights(info.levels.filter((level) => isPlaylist(level.url)))
      : streamHeights(url)
  }

  async function selectDownload(
    urls: string[],
    signal: AbortSignal,
    hints?: ReadonlyMap<string, number>,
    maximum = Infinity,
  ): Promise<Download | undefined> {
    const paths = new Map<string, string>()
    const declared = new Map<string, number>()
    const unlabelled: Level[] = []
    const seen = new Set<string>()
    async function visit(url: string, depth = 0): Promise<void> {
      if (signal.aborted || seen.has(url) || depth >= 3 || !/^https?:\/\//i.test(url)) return
      seen.add(url)
      let path = url
      if (isPlaylist(url)) {
        const info = await downloadProbe(signal, (active) => manifest(url, active, true))
        if (!info || signal.aborted) return
        if (info.blocked || info.separate) return
        if (info.levels.length) {
          for (const level of info.levels) {
            if (level.height) declared.set(level.url, Math.max(declared.get(level.url) ?? 0, level.height))
            else unlabelled.push(level)
          }
          await Promise.all(
            info.levels
              .filter((level) => level.height <= maximum && isPlaylist(level.url))
              .map((level) => visit(level.url, depth + 1)),
          )
          return
        }
        if (!info.segment) return
        path = info.segment
      } else if (!/^[^?#]*\.(?:mp4|m4v|mov|webm|mkv)(?:[?#]|$)/i.test(url)) return
      paths.set(url, path)
    }
    await Promise.all(urls.map((url) => visit(url)))
    if (signal.aborted) return
    const choices: { url: string; height: number; speed: number }[] = []
    await Promise.all(
      [...paths].map(async ([url, path]) => {
        const cached = cache.get(url)
        const current = cached && cached.until > Date.now() ? cached : undefined
        const height = declared.get(url) || hints?.get(url) || current?.sample?.height || 0
        if (height > maximum) return
        const result = await downloadProbe(signal, (active) => sample(path, active, height))
        if (!result || signal.aborted) return
        if (result.height) declared.set(url, result.height)
        if (!height && result.height) {
          const reading = current ?? emptyReading()
          reading.sample = result
          remember(url, reading)
        }
        if (result.height <= maximum) choices.push({ url, height: result.height, speed: result.speed })
      }),
    )
    if (signal.aborted) return
    for (const level of unlabelled) level.height = declared.get(level.url) ?? 0
    const best = choices.sort((a, b) => b.height - a.height || b.speed - a.speed)[0]
    if (best) return best.height ? { url: best.url, height: best.height } : { url: best.url }
  }

  function knownHeights(levels: Level[]) {
    return [...new Set(levels.map((level) => level.height).filter(Boolean))].sort((a, b) => b - a)
  }
  function streamHeights(url: string): readonly number[] {
    const value = cache.get(url)
    if (!value) return []
    if (!value.levels.length && value.sample?.height) return [value.sample.height]
    return knownHeights(value.levels)
  }
  function streamVariant(url: string, height: number, mode: 'cached' | 'fresh' = 'cached') {
    const value = cache.get(url)
    if (!value || value.separate || !height) return
    if (!value.levels.length) {
      return value.sample?.height && matchesTarget(value.sample.height, height) ? url : undefined
    }
    if (mode === 'fresh' && value.until <= Date.now()) return
    const exact = value.levels.find((level) => level.height === height)
    if (exact) return exact.url
    return value.levels.find((level) => matchesTarget(level.height, height))?.url
  }
  function invalidateStream(url: string) {
    const entry = cache.get(url)
    if (entry) entry.until = 0
  }
  return {
    selectStream,
    setDownloadLimit,
    selectDownload,
    inspectStream,
    streamHeights,
    streamVariant,
    invalidateStream,
    clear: () => cache.clear(),
  }
}
