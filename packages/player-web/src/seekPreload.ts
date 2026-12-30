import { bufferedAt } from '@kuritv/core/playback'
import type { Fragment, LevelDetails, MediaFragment } from 'hls.js'

const maxParallel = 2
const maxStops = 6
const secondsPerStop = 15
const maxFragmentsPerStop = 6

export function fragmentKey(frag: Fragment, start = 0, end = 0) {
  return JSON.stringify([frag.type, frag.level, frag.cc, frag.sn, frag.url, start, end])
}

export function createSeekPreload(
  video: HTMLVideoElement,
  signal: AbortSignal,
  has: (key: string) => boolean,
  save: (key: string, frag: Fragment, data: ArrayBuffer, elapsed: number) => void,
) {
  let disabled = false
  let previous: number | undefined
  let stops: MediaFragment[][] = []
  const pending = new Map<string, { controller: AbortController; done: Promise<void> }>()

  function reset() {
    previous = undefined
    stops = []
    for (const task of pending.values()) task.controller.abort()
    pending.clear()
  }

  async function load(key: string, frag: MediaFragment, controller: AbortController) {
    const start = frag.byteRangeStartOffset ?? 0
    const end = frag.byteRangeEndOffset
    const timer = setTimeout(() => controller.abort(), 8000)
    const before = performance.now()
    try {
      const response = await fetch(frag.url, {
        signal: controller.signal,
        priority: 'low',
        headers: end ? { Range: `bytes=${start}-${end - 1}` } : undefined,
      })
      const valid = end
        ? response.status === 206 &&
          response.headers.get('Content-Range')?.startsWith(`bytes ${start}-${end - 1}/`)
        : response.status === 200
      if (!valid) {
        controller.abort()
        console.warn('预加载分片响应异常', response.status)
        return
      }
      const data = await response.arrayBuffer()
      if (controller.signal.aborted) return
      if (!data.byteLength || (end && data.byteLength !== end - start)) {
        console.warn('预加载分片长度异常', frag.sn)
        return
      }
      save(key, frag, data, performance.now() - before)
    } catch {
      if (!controller.signal.aborted) console.warn('预加载分片失败', frag.sn)
    } finally {
      clearTimeout(timer)
    }
  }

  function pump() {
    if (!stops.length || pending.size >= maxParallel || video.seeking || video.readyState < 2) return
    const end = bufferedAt(video.buffered, video.currentTime)
    if (end < Math.min(video.duration - 0.05, video.currentTime + video.playbackRate * 6)) return
    for (const stop of stops) {
      if (pending.size >= maxParallel) break
      while (stop.length) {
        const frag = stop[0]
        const key = fragmentKey(frag, frag.byteRangeStartOffset, frag.byteRangeEndOffset)
        if (pending.has(key)) break
        if (has(key)) {
          stop.shift()
          continue
        }
        if (frag.loader) break
        const controller = new AbortController()
        const done = load(key, frag, controller).then(() => {
          if (pending.get(key)?.controller !== controller) return
          pending.delete(key)
          if (has(key)) stop.shift()
          else stop.length = 0
          pump()
        })
        pending.set(key, { controller, done })
        break
      }
    }
    stops = stops.filter((stop) => stop.length)
  }

  signal.addEventListener('abort', reset, { once: true })
  for (const event of ['seeked', 'progress', 'timeupdate']) video.addEventListener(event, pump, { signal })
  return {
    pump,
    reset,
    disable() {
      disabled = true
      reset()
    },
    pending: (key: string) => pending.get(key)?.done,
    noteSeek(time: number, details?: LevelDetails) {
      if (disabled || signal.aborted || !Number.isFinite(time) || time < 0 || !details || details.live) return
      const from = previous
      previous = time
      if (from === undefined) return
      const fragments = details.fragments
      const index = fragments.findIndex((frag) => frag.start <= from && from < frag.end)
      if (index < 0) return
      const stop: MediaFragment[] = []
      for (let i = index; i < fragments.length && i < index + maxFragmentsPerStop; i++) {
        const frag = fragments[i]
        if (frag.gap || !frag.url || frag.start >= from + secondsPerStop) break
        stop.push(frag)
      }
      if (stop.length) {
        stops = [stop, ...stops.filter((other) => other[0] !== stop[0])].slice(0, maxStops)
        pump()
      }
    },
  }
}
