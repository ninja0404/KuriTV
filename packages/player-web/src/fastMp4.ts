import { createFile, MP4BoxBuffer } from 'mp4box'
import { createRangeCache } from './chunkStore'

const block = 512 * 1024
const maxRequest = 8 * block
class PlaybackError extends Error {}
class TransientError extends PlaybackError {}

export function trimBefore(keys: number[], now: number, bytesPerSecond: number) {
  const behind = Math.min(180, Math.max(8, (24 * 1024 * 1024) / bytesPerSecond))
  let low = 0
  let high = keys.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (keys[mid] <= now - behind) low = mid + 1
    else high = mid
  }
  // MSE also removes frames up to the next keyframe. Keep the preceding decode boundary.
  return low ? Math.max(0, keys[low - 1] - 0.01) : 0
}

export function readRange(header: string | null, offset: number, size?: number, limit = block) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(header ?? '')
  if (!match) throw new PlaybackError('片源不支持分段读取')
  const [, first, last, total] = match.map(Number)
  if (
    !Number.isSafeInteger(total) ||
    first !== offset ||
    last < first ||
    last >= total ||
    last - first >= limit ||
    (size !== undefined && total !== size)
  )
    throw new PlaybackError('片源返回了错误的文件范围')
  return { length: last - first + 1, total }
}

function update(buffer: SourceBuffer, signal: AbortSignal, operation: () => void) {
  return new Promise<void>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      clear()
      reject(new PlaybackError('写入媒体缓冲区超时'))
    }, 10000)
    const done = (event: Event) => {
      clear()
      if (event.type === 'updateend') resolve()
      else reject(new PlaybackError('无法读取媒体分段'))
    }
    const clear = () => {
      clearTimeout(timer)
      buffer.removeEventListener('updateend', done)
      buffer.removeEventListener('error', done)
      signal.removeEventListener('abort', done)
    }
    if (signal.aborted) {
      clear()
      return reject(signal.reason)
    }
    signal.addEventListener('abort', done)
    buffer.addEventListener('updateend', done)
    buffer.addEventListener('error', done)
    try {
      operation()
    } catch (error) {
      clear()
      reject(error)
    }
  })
}

export async function startFastMp4(
  video: HTMLVideoElement,
  address: string,
  position: number,
  signal: AbortSignal,
  onError: (message: string, position: number) => void,
  onRetry: (reason: string) => void,
  onCacheUnavailable?: () => void,
): Promise<void> {
  if (signal.aborted) return
  const failure = (reason: string) =>
    onError(
      '无法高速播放，' + reason + '，可重新加载或选择 2× 及以下倍速切回普通播放',
      video.readyState >= 1 ? video.currentTime : position,
    )
  if (typeof MediaSource === 'undefined') return failure('系统不支持分段播放')
  const source = new MediaSource()
  const url = URL.createObjectURL(source)
  const file = createFile()
  const buffers = new Map<number, SourceBuffer>()
  const queue: Array<{ id: number; buffer: ArrayBuffer }> = []
  const ended = new Set<number>()
  const life = new AbortController()
  let request: AbortController | undefined
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  let leftover = new Uint8Array(0) as Uint8Array
  let nextByte = 0
  let remaining = 0
  let batch = 2 * block
  let chunk = block / 2
  let ahead = 18
  let bytesPerSecond = 0
  let keys: number[] = []
  let watchdog = 0
  let prefix: MP4BoxBuffer | undefined
  let size: number | undefined
  let tag: string | null = null
  const cache = onCacheUnavailable && createRangeCache(signal, onCacheUnavailable)
  let offset = 0
  let duration = 0
  let target = 0
  let pending: number | undefined
  let running = false
  let retryBudget = 2

  function stop() {
    clearTimeout(watchdog)
    life.abort()
    request?.abort()
    file.stop()
    queue.length = 0
    signal.removeEventListener('abort', stop)
    URL.revokeObjectURL(url)
    if (video.src === url) {
      video.removeAttribute('src')
      video.load()
    }
  }

  function watch() {
    clearTimeout(watchdog)
    watchdog = window.setTimeout(() => {
      if (life.signal.aborted || video.readyState >= 3 || video.ended) return
      failure('等待媒体数据超时')
      stop()
    }, 25000)
  }

  async function read() {
    try {
      return await readOnce(retryBudget ? 8000 : 20000)
    } catch (error) {
      if (life.signal.aborted || pending !== undefined || !retryBudget || !(error instanceof TransientError))
        throw error
      retryBudget--
      onRetry(error.message)
      return readOnce(12000)
    }
  }

  async function readOnce(timeout: number) {
    if (prefix && offset < prefix.byteLength) {
      const data = prefix.slice(offset, offset + chunk) as MP4BoxBuffer
      data.fileStart = offset
      return data
    }
    if (request?.signal.aborted || nextByte !== offset || !remaining) {
      request?.abort()
      reader = undefined
    }
    if (!reader && cache && offset > 0) {
      const bytes = await cache.read(offset)
      if (life.signal.aborted || pending !== undefined) throw new DOMException('Aborted', 'AbortError')
      if (bytes) {
        const data = bytes as MP4BoxBuffer
        data.fileStart = offset
        return data
      }
    }
    if (!reader) request = new AbortController()
    const controller = request!
    const timer = window.setTimeout(() => controller.abort(), timeout)
    try {
      if (!reader) {
        const last = Math.min(offset + batch, size ?? Infinity, cache?.next(offset) ?? Infinity) - 1
        const response = await fetch(address, {
          headers: { Range: 'bytes=' + offset + '-' + last },
          signal: controller.signal,
        })
        if ([502, 503, 504].includes(response.status) && !response.headers.has('Retry-After'))
          throw new TransientError('片源返回 HTTP ' + response.status)
        if (response.status !== 206)
          throw new PlaybackError(response.ok ? '片源不支持分段读取' : '片源返回 HTTP ' + response.status)
        const range = readRange(response.headers.get('Content-Range'), offset, size, batch)
        const etag = response.headers.get('ETag')
        if (tag && etag && tag !== etag) throw new PlaybackError('播放文件发生变化')
        tag ??= etag
        size = range.total
        remaining = range.length
        nextByte = offset
        leftover = new Uint8Array()
        reader = response.body?.getReader()
        if (!reader) throw new PlaybackError('片源未返回数据')
      }
      const data = new MP4BoxBuffer(Math.min(remaining, chunk))
      data.fileStart = offset
      const bytes = new Uint8Array(data)
      let received = 0
      while (received < bytes.length) {
        if (!leftover.byteLength) {
          const { value, done } = await reader.read()
          if (done) throw new PlaybackError('视频分段不完整')
          if (value.byteLength > remaining) throw new PlaybackError('视频分段过长')
          leftover = value
        }
        const count = Math.min(leftover.byteLength, bytes.length - received)
        bytes.set(leftover.subarray(0, count), received)
        leftover = leftover.subarray(count)
        remaining -= count
        received += count
      }
      if (!remaining) {
        if (!(await reader.read()).done) throw new PlaybackError('视频分段过长')
        reader = undefined
        request = undefined
      }
      nextByte += bytes.length
      if (offset === 0) prefix = data
      else cache?.put(offset, data)
      return data
    } catch (error) {
      if (controller.signal.aborted) throw new TransientError('片源响应超时')
      controller.abort()
      if (error instanceof TypeError) throw new TransientError('分段连接中断')
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async function append(id: number, bytes: ArrayBuffer) {
    const buffer = buffers.get(id)!
    for (let start = 0; start < bytes.byteLength; start += block) {
      const part = new Uint8Array(bytes, start, Math.min(block, bytes.byteLength - start))
      await update(buffer, life.signal, () => buffer.appendBuffer(part))
    }
  }

  async function prepare() {
    let scanned = 0
    file.onError = () => {
      throw new PlaybackError('MP4 索引损坏')
    }
    while (!file.moov) {
      const data = await read()
      scanned += data.byteLength
      if (scanned > 32 * 1024 * 1024) throw new PlaybackError('MP4 索引过大')
      const next = file.appendBuffer(data)
      if (!file.moov && (!Number.isSafeInteger(next) || next <= offset || next >= size!))
        throw new PlaybackError('未找到 MP4 索引')
      offset = next
    }
    const movie = file.getInfo()
    duration = movie.duration / movie.timescale
    if (!movie.videoTracks.length || movie.isFragmented || !Number.isFinite(duration) || duration <= 0)
      throw new PlaybackError('该文件不是普通点播 MP4')
    bytesPerSecond = Math.ceil(size! / duration)
    chunk = Math.min(block / 2, Math.max(4096, bytesPerSecond))
    ahead = Math.min(18, Math.max(3, (12 * 1024 * 1024) / bytesPerSecond))
    batch = Math.min(maxRequest, Math.max(block, bytesPerSecond * 6))
    const tracks = [...movie.videoTracks.slice(0, 1), ...movie.audioTracks.slice(0, 1)]
    keys = file
      .getTrackSamplesInfo(tracks[0].id)
      .filter((sample) => sample.is_sync)
      .map((sample) => sample.dts / sample.timescale)
    for (const track of tracks) {
      const mime = (track.video ? 'video' : 'audio') + '/mp4; codecs="' + track.codec + '"'
      if (!track.nb_samples || !MediaSource.isTypeSupported(mime))
        throw new PlaybackError('系统不支持该音视频编码')
      buffers.set(track.id, source.addSourceBuffer(mime))
      file.setSegmentOptions(track.id, null, {
        nbSamples: 24,
        rapAlignement: false,
        sizePerSegment: block - 1024,
      })
    }
    file.onSegment = (id, _, buffer, next, last) => {
      queue.push({ id, buffer })
      file.releaseUsedSamples(id, next)
      if (last) ended.add(id)
    }
    target = Number.isFinite(position) ? Math.max(0, Math.min(position, duration)) : 0
    source.duration = duration
    if (target > 0) video.currentTime = target
    for (const init of file.initializeSegmentation('per-track')) await append(init.id, init.buffer)
    pending = target
    video.addEventListener('seeking', seek, { signal: life.signal })
    video.addEventListener('timeupdate', pump, { signal: life.signal })
    video.addEventListener('waiting', pump, { signal: life.signal })
  }

  function seek() {
    const time = video.currentTime
    const ranges = video.buffered
    if (pending === undefined) {
      for (let i = 0; i < ranges.length; i++) if (ranges.start(i) <= time && ranges.end(i) > time) return
      if (!ranges.length && running && Math.abs(time - target) < 0.01) return
    }
    watch()
    pending = time
    request?.abort()
    void pump()
  }

  async function reset(time: number) {
    target = time
    file.stop()
    queue.length = 0
    ended.clear()
    offset = Infinity
    let keyTime = Math.max(0, Math.min(time, duration - 0.1))
    for (const [id, buffer] of buffers) {
      const track = file.getTrackById(id)
      file.releaseUsedSamples(id, Math.min(track.nextSample + 1, track.samples.length))
      const key = file.seekTrack(keyTime, true, track)
      file.releaseUsedSamples(id, track.nextSample)
      offset = Math.min(offset, key.offset)
      keyTime = Math.max(0, key.time - 0.1)
      if (buffer.buffered.length) await update(buffer, life.signal, () => buffer.remove(0, Infinity))
    }
    file.start()
  }

  async function pump() {
    if (running || life.signal.aborted) return
    running = true
    try {
      if (!buffers.size) await prepare()
      while (!life.signal.aborted) {
        if (pending !== undefined) {
          const time = pending
          pending = undefined
          await reset(time)
          continue
        }
        if (queue.length) {
          const item = queue.shift()!
          await append(item.id, item.buffer)
          continue
        }
        if (ended.size === buffers.size) {
          if (source.readyState === 'open') source.endOfStream()
          return
        }
        const now = video.currentTime
        const ranges = video.buffered
        if (ranges.length && ranges.end(ranges.length - 1) > now + ahead) return
        const cutoff = trimBefore(keys, now, bytesPerSecond)
        for (const buffer of buffers.values()) {
          if (buffer.buffered.length && buffer.buffered.start(0) < cutoff - 1)
            await update(buffer, life.signal, () => buffer.remove(0, cutoff))
        }
        if (pending !== undefined) continue
        if (!Number.isSafeInteger(offset) || offset < 0 || offset >= size!)
          throw new PlaybackError('分段读取提前结束')
        const data = await read()
        if (pending !== undefined || life.signal.aborted) continue
        const next = file.appendBuffer(data)
        if (next === offset && !queue.length) throw new PlaybackError('无法定位媒体分段')
        offset = next
      }
    } catch (error) {
      if (!life.signal.aborted && pending === undefined) {
        if (error instanceof DOMException && error.name === 'QuotaExceededError')
          failure('系统媒体缓冲区已满')
        else failure(error instanceof PlaybackError ? error.message : '片源读取或解码失败')
        stop()
      }
    } finally {
      running = false
      if (!life.signal.aborted && pending !== undefined) void pump()
    }
  }

  signal.addEventListener('abort', stop, { once: true })
  source.addEventListener('sourceopen', pump, { once: true, signal: life.signal })
  video.addEventListener('waiting', watch, { signal: life.signal })
  video.addEventListener('canplay', () => clearTimeout(watchdog), { signal: life.signal })
  watch()
  video.src = url
}
