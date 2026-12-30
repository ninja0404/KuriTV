import { createChunkStore } from './chunkStore'
import { createSeekPreload, fragmentKey } from './seekPreload'
import type {
  Fragment,
  FragmentLoaderConstructor,
  FragmentLoaderContext,
  LoaderCallbacks,
  LoaderConfiguration,
} from 'hls.js'

export type MediaSpan = [number, number]

export function mergeSpans(spans: MediaSpan[]) {
  const merged: MediaSpan[] = []
  for (const [start, end] of spans.sort((a, b) => a[0] - b[0])) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    const last = merged.at(-1)
    if (last && start <= last[1] + 0.001) last[1] = Math.max(end, last[1])
    else merged.push([start, end])
  }
  return merged
}

type Chunk = {
  id: number
  level: number
  span?: MediaSpan
  elapsed: number
  stored: Promise<boolean>
}

export function createFragmentCache(
  Base: FragmentLoaderConstructor,
  video: HTMLVideoElement,
  signal: AbortSignal,
  onRanges: (ranges: MediaSpan[]) => void,
  onUnavailable: () => void,
  isLive: () => boolean,
) {
  const chunks = new Map<string, Chunk>()
  const idToKey = new Map<number, string>()
  const preload = createSeekPreload(video, signal, (key) => chunks.has(key), remember)
  let level = -1
  const publish = () => {
    if (signal.aborted) return
    const spans: MediaSpan[] = []
    for (const chunk of chunks.values()) {
      if (chunk.level === level && chunk.span) spans.push(chunk.span)
    }
    onRanges(mergeSpans(spans))
  }
  const cache = createChunkStore(
    signal,
    () => {
      preload.disable()
      onUnavailable()
    },
    (id) => {
      const key = idToKey.get(id)
      if (!key) return
      idToKey.delete(id)
      const removed = chunks.get(key)
      if (removed?.id === id) {
        chunks.delete(key)
        if (removed.level === level && removed.span) publish()
      }
    },
  )
  function remember(key: string, frag: Fragment, data: ArrayBuffer, elapsed: number) {
    const entry = cache.put(data)
    if (!entry) return
    const prev = chunks.get(key)
    if (prev) idToKey.delete(prev.id)
    const chunk: Chunk = { ...entry, level: frag.level, elapsed }
    chunks.set(key, chunk)
    idToKey.set(entry.id, key)
    void entry.stored.then((ok) => {
      if (!ok) {
        if (chunks.get(key)?.id === entry.id) chunks.delete(key)
        idToKey.delete(entry.id)
      } else if (!signal.aborted && frag.type === 'main' && typeof frag.sn === 'number') {
        chunk.span = [frag.start, frag.start + frag.duration]
        if (level < 0) level = frag.level
        if (level === frag.level) publish()
      }
    })
  }

  class FragmentLoader extends Base {
    private cancelRead?: () => void

    load(
      ctx: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: LoaderCallbacks<FragmentLoaderContext>,
    ) {
      const { frag, part, url, rangeStart, rangeEnd } = ctx
      if (isLive() || part || frag.type === 'subtitle') return super.load(ctx, config, callbacks)
      const key = fragmentKey(frag, rangeStart, rangeEnd)
      const network = () =>
        super.load(ctx, config, {
          ...callbacks,
          onProgress: undefined,
          onSuccess: (response, stats, context, details) => {
            const data = response.data
            if (data instanceof ArrayBuffer) {
              if (!rangeEnd || rangeEnd - (rangeStart ?? 0) === data.byteLength)
                remember(key, frag, data, stats.loading.end - stats.loading.start)
              callbacks.onProgress?.(stats, context, data, details)
            }
            callbacks.onSuccess(response, stats, context, details)
          },
        })
      const pending = preload.pending(key)
      if (!pending && !chunks.has(key)) return network()
      const stats = this.stats
      this.context = ctx
      this.cancelRead = () => {
        this.cancelRead = undefined
        stats.aborted = true
        callbacks.onAbort?.(stats, ctx, null)
      }
      const read = async () => {
        if (pending) await pending
        if (!this.cancelRead || signal.aborted) return
        const chunk = chunks.get(key)
        const data = chunk && (await cache.read(chunk))
        if (!this.cancelRead || signal.aborted) return
        this.cancelRead = undefined
        if (!chunk || !data) {
          chunks.delete(key)
          publish()
          network()
          return
        }
        const now = performance.now()
        // Reuse the original transfer time so a local read does not inflate the ABR estimate.
        stats.loading.start = stats.loading.first = now - chunk.elapsed
        stats.loading.end = now
        stats.loaded = stats.total = data.byteLength
        callbacks.onProgress?.(stats, ctx, data, null)
        callbacks.onSuccess({ url, data, code: 200 }, stats, ctx, null)
      }
      void read()
    }

    abort() {
      if (this.cancelRead) this.cancelRead()
      else super.abort()
    }

    destroy() {
      this.cancelRead = undefined
      super.destroy()
    }
  }
  return {
    FragmentLoader,
    preload,
    selectLevel(next: number) {
      if (level === next) return
      preload.reset()
      level = next
      publish()
    },
  }
}
