import { bufferedAt, mediaError, streamError } from '@kuritv/core/playback'
import type Hls from 'hls.js'
import type { Events, FragmentLoaderConstructor } from 'hls.js'
import { createFragmentCache, type MediaSpan } from './fragmentCache'
import workerPath from 'hls.js/dist/hls.worker.js?url'
import type Mpegts from 'mpegts.js'

type MpegtsModule = typeof Mpegts
type MpegtsPlayer = ReturnType<MpegtsModule['createPlayer']>
export type MpegtsStreamType = 'flv' | 'mpegts'

type Source = {
  address: string
  sourceUrl?: string
  position: number
  hls: boolean
  segmented: boolean
  compatibility: boolean
  live: boolean
  local: boolean
}

type PlaybackEvents = {
  shouldPlay: () => boolean
  onBusy: (busy: boolean) => void
  onCached?: (ranges: MediaSpan[]) => void
  onCacheUnavailable?: () => void
  onError: (message: string, position?: number) => void
  onRetry: (reason: string) => void
  onLevels: (levels: string[]) => void
  onLevelSwitched?: (level: number, label: string) => void
  onAudioTracks: (names: string[]) => void
  onAudioTrack: (index: number) => void
}

function formatHlsLevel(level: { height?: number; bitrate?: number }) {
  return level.height ? level.height + 'p' : Math.round((level.bitrate ?? 0) / 1000) + ' kbps'
}

function stripQueryAndHash(raw: string) {
  const withoutHash = raw.split('#')[0]
  const queryIndex = withoutHash.indexOf('?')
  return queryIndex >= 0 ? withoutHash.slice(0, queryIndex) : withoutHash
}

function unwrapProxyTarget(raw: string) {
  const withoutHash = raw.split('#')[0]
  const queryIndex = withoutHash.indexOf('?')
  if (queryIndex < 0) return undefined
  const target = new URLSearchParams(withoutHash.slice(queryIndex + 1)).get('url')
  return target?.trim() || undefined
}

function expandCandidateUrls(raw?: string) {
  if (!raw) return []
  const unwrapped = unwrapProxyTarget(raw)
  return unwrapped ? [raw, unwrapped] : [raw]
}

export function detectMpegtsType(sourceUrl?: string, address?: string): MpegtsStreamType | null {
  const candidates = [...expandCandidateUrls(sourceUrl), ...expandCandidateUrls(address)]
  if (candidates.some((candidate) => /\.m3u8$/i.test(stripQueryAndHash(candidate)))) return null
  for (const candidate of candidates) {
    const pathname = stripQueryAndHash(candidate)
    if (/\.flv$/i.test(pathname)) return 'flv'
    if (/\.(?:ts|m2ts)$/i.test(pathname)) return 'mpegts'
  }
  return null
}

function mpegtsError(
  errorTypes: MpegtsModule['ErrorTypes'],
  errorDetails: MpegtsModule['ErrorDetails'],
  type: string,
  detail?: string,
  info?: { code?: number; msg?: string },
) {
  const status = typeof info?.code === 'number' && info.code >= 400 ? info.code : undefined
  if (status) return streamError('networkError', status)
  if (detail === errorDetails.NETWORK_TIMEOUT) return '片源响应超时，请重新加载或切换片源'
  if (detail === errorDetails.NETWORK_UNRECOVERABLE_EARLY_EOF) return '视频流连接中断，请重新加载或切换片源'
  if (detail === errorDetails.MEDIA_CODEC_UNSUPPORTED)
    return '当前浏览器不支持该视频流的音视频编码，请切换片源'
  if (detail === errorDetails.MEDIA_FORMAT_UNSUPPORTED || detail === errorDetails.MEDIA_FORMAT_ERROR)
    return '视频流格式不受支持或数据损坏，请切换片源'
  if (detail === errorDetails.MEDIA_MSE_ERROR) return '视频流解码缓冲失败，请重新加载或切换片源'
  if (type === errorTypes.NETWORK_ERROR) return streamError('networkError')
  if (type === errorTypes.MEDIA_ERROR) return '视频流无法解析，请切换片源或检查格式'
  return '视频流播放失败，请重新加载或切换片源'
}

function waitForBuffer(
  video: HTMLVideoElement,
  signal: AbortSignal,
  hls: Hls,
  event: Events.BUFFER_APPENDED,
) {
  return new Promise<void>((resolve) => {
    const listeners = new AbortController()
    const finish = () => {
      clearTimeout(timer)
      hls.off(event, check)
      listeners.abort()
      resolve()
    }
    const check = () => {
      const { buffered, currentTime, duration, playbackRate } = video
      const atStart = currentTime === 0 && buffered.length > 0 && buffered.start(0) < 0.25
      const end = atStart ? buffered.end(0) : bufferedAt(buffered, currentTime)
      if (playbackRate <= 2 || end >= Math.min(duration - 0.05, currentTime + playbackRate * 3)) finish()
    }
    const timer = setTimeout(finish, 8500)
    hls.on(event, check)
    for (const event of ['canplay', 'seeked', 'ratechange'])
      video.addEventListener(event, check, { signal: listeners.signal })
    for (const event of ['play', 'error']) video.addEventListener(event, finish, { signal: listeners.signal })
    signal.addEventListener('abort', finish, { signal: listeners.signal })
    check()
  })
}

export type PlaybackSession = ReturnType<typeof attachPlayback>

export function attachPlayback(video: HTMLVideoElement, source: Source, events: PlaybackEvents) {
  const controller = new AbortController()
  const { signal } = controller
  const { address, compatibility, live, position, segmented } = source
  const fastMp4 = segmented && !source.hls
  const useHls = source.hls && (segmented || !video.canPlayType('application/vnd.apple.mpegurl'))
  const mpegtsType = !fastMp4 && !source.hls ? detectMpegtsType(source.sourceUrl, address) : null
  const native = !fastMp4 && !useHls && !mpegtsType
  let hls: Hls | undefined
  let cache: ReturnType<typeof createFragmentCache> | undefined
  let mpegtsPlayer: MpegtsPlayer | undefined
  let mpegtsErrorEvent: string | undefined
  let onMpegtsError: ((...args: unknown[]) => void) | undefined
  let prebuffering = false
  let failed = false
  let disposed = false

  function teardownMpegts() {
    const player = mpegtsPlayer
    if (!player) return
    mpegtsPlayer = undefined
    if (mpegtsErrorEvent && onMpegtsError) player.off(mpegtsErrorEvent, onMpegtsError)
    mpegtsErrorEvent = undefined
    onMpegtsError = undefined
    try {
      player.pause()
    } catch {}
    try {
      player.unload()
    } catch {}
    try {
      player.detachMediaElement()
    } catch {}
    try {
      player.destroy()
    } catch {}
  }

  function fail(message: string, at?: number) {
    if (signal.aborted) return
    events.onBusy(false)
    if (!message) return
    if (!live && at === undefined && Number.isFinite(video.currentTime) && video.currentTime > 0)
      at = video.currentTime
    failed = true
    controller.abort()
    hls?.stopLoad()
    teardownMpegts()
    if (!video.paused) video.pause()
    events.onError(message, at)
  }
  let started = false
  let playing = false
  let presented = false
  let frame: number | undefined

  function cancelFrame() {
    if (frame === undefined) return
    video.cancelVideoFrameCallback(frame)
    frame = undefined
  }

  function watchFrame() {
    if (started || typeof video.requestVideoFrameCallback !== 'function') return
    cancelFrame()
    presented = false
    const id = video.requestVideoFrameCallback(() => {
      if (frame !== id) return
      frame = undefined
      presented = true
      ready()
    })
    frame = id
  }

  function ready() {
    if (prebuffering || video.seeking || video.readyState < 2) return
    if (!started && events.shouldPlay()) {
      if (!playing || video.paused) return
      if (!presented && video.videoWidth > 0 && typeof video.requestVideoFrameCallback === 'function') {
        if (frame === undefined) watchFrame()
        return
      }
      started = true
    }
    events.onBusy(false)
  }

  signal.addEventListener('abort', cancelFrame, { once: true })
  video.addEventListener('loadstart', watchFrame, { signal })
  video.addEventListener('seeking', watchFrame, { signal })
  video.addEventListener('canplay', ready, { signal })
  video.addEventListener('seeked', ready, { signal })
  video.addEventListener(
    'playing',
    () => {
      playing = true
      ready()
    },
    { signal },
  )
  video.addEventListener(
    'waiting',
    () => {
      if (playing && !started) watchFrame()
      playing = false
      if (!video.paused) events.onBusy(true)
    },
    { signal },
  )
  video.addEventListener(
    'error',
    () => {
      if (!video.error) return
      const message = mediaError(video.error.code, source.local)
      fail(fastMp4 && message ? '高速播放解码失败，请切换至 2× 或更低倍速' : message)
    },
    { signal },
  )

  async function startHls() {
    const { default: Engine } = await import('hls.js')
    if (signal.aborted) return
    if (!Engine.isSupported()) {
      fail('当前系统缺少 HLS 播放支持')
      return
    }
    cache =
      !live && !source.local && !compatibility && typeof indexedDB !== 'undefined'
        ? createFragmentCache(
            Engine.DefaultConfig.loader as FragmentLoaderConstructor,
            video,
            signal,
            (ranges) => events.onCached?.(ranges),
            () => events.onCacheUnavailable?.(),
            () => !!hls?.latestLevelDetails?.live,
          )
        : undefined
    const engine = new Engine({
      fLoader: cache?.FragmentLoader,
      workerPath,
      preferManagedMediaSource: false,
      abrMaxWithRealBitrate: true,
      startPosition: !live && position > 0 ? position : -1,
      maxBufferLength: compatibility ? 8 : 45,
      maxMaxBufferLength: compatibility ? 12 : 90,
      backBufferLength: live ? 30 : 180,
      enableWorker: true,
    })
    hls = engine
    if (cache) engine.on(Engine.Events.BUFFER_APPENDED, cache.preload.pump)
    const { config } = engine
    const { abrBandWidthFactor, abrBandWidthUpFactor } = config
    function accountForSpeed() {
      const consumption = Math.max(1, video.playbackRate)
      config.abrBandWidthFactor = abrBandWidthFactor / consumption
      config.abrBandWidthUpFactor = abrBandWidthUpFactor / consumption
    }
    accountForSpeed()
    video.addEventListener('ratechange', accountForSpeed, { signal })
    engine.on(Engine.Events.MANIFEST_PARSED, (_, data) => {
      if (!signal.aborted) events.onLevels(data.levels.map(formatHlsLevel))
    })
    if (Engine.Events.LEVEL_SWITCHED) {
      engine.on(Engine.Events.LEVEL_SWITCHED, (_, data) => {
        if (signal.aborted) return
        cache?.selectLevel(data.level)
        const level = engine.levels[data.level]
        events.onLevelSwitched?.(data.level, level ? formatHlsLevel(level) : '')
      })
    }
    engine.on(Engine.Events.AUDIO_TRACKS_UPDATED, (_, data) => {
      if (!signal.aborted) events.onAudioTracks(data.audioTracks.map((x) => x.name || x.lang || '默认'))
    })
    engine.on(Engine.Events.AUDIO_TRACK_SWITCHED, (_, data) => {
      if (!signal.aborted) events.onAudioTrack(data.id)
    })
    engine.on(Engine.Events.ERROR, (_, data) => {
      if (signal.aborted) return
      const status = data.response?.code
      if (!data.fatal) {
        if (live || source.local || compatibility || video.readyState !== 0) return
        if (!status || ![401, 403, 404, 410, 429, 444].includes(status)) return
        if (engine.levels.length > 1 || engine.latestLevelDetails?.live) return
        if (data.frag && data.frag.type !== 'main') return
        if (!['manifestLoadError', 'levelLoadError', 'fragLoadError', 'keyLoadError'].includes(data.details))
          return
      }
      fail(streamError(data.type, status, data.details))
    })
    engine.loadSource(address)
    if (signal.aborted) return
    engine.attachMedia(video)
    if (!signal.aborted && events.shouldPlay() && !live && video.playbackRate > 2) {
      prebuffering = true
      await waitForBuffer(video, signal, engine, Engine.Events.BUFFER_APPENDED)
      prebuffering = false
      if (!signal.aborted && !events.shouldPlay()) events.onBusy(false)
    }
  }

  async function startMpegts(type: MpegtsStreamType) {
    const mod = await import('mpegts.js')
    if (signal.aborted) return
    const mpegts = (mod as unknown as { default?: MpegtsModule }).default ?? (mod as unknown as MpegtsModule)
    if (!mpegts.isSupported()) {
      fail('当前系统缺少 FLV / MPEG-TS 播放支持')
      return
    }
    const player = mpegts.createPlayer(
      {
        type,
        isLive: live,
        url: address,
      },
      {
        enableWorker: false,
        enableStashBuffer: !live,
        isLive: live,
        autoCleanupSourceBuffer: true,
      },
    )
    mpegtsPlayer = player
    mpegtsErrorEvent = mpegts.Events.ERROR
    onMpegtsError = (errorType: unknown, errorDetail?: unknown, errorInfo?: unknown) => {
      if (signal.aborted) return
      const info =
        errorInfo && typeof errorInfo === 'object'
          ? (errorInfo as { code?: number; msg?: string })
          : undefined
      fail(
        mpegtsError(
          mpegts.ErrorTypes,
          mpegts.ErrorDetails,
          String(errorType ?? ''),
          typeof errorDetail === 'string' ? errorDetail : undefined,
          info,
        ),
      )
    }
    player.on(mpegtsErrorEvent, onMpegtsError)
    if (!live && position > 0) {
      video.addEventListener(
        'loadedmetadata',
        () => {
          if (Number.isFinite(video.duration) && video.duration > position + 1) video.currentTime = position
        },
        { once: true, signal },
      )
    }
    player.attachMediaElement(video)
    if (signal.aborted) {
      teardownMpegts()
      return
    }
    player.load()
  }

  async function start() {
    if (fastMp4) {
      const { startFastMp4 } = await import('./fastMp4')
      if (signal.aborted) return
      await startFastMp4(
        video,
        address,
        position,
        signal,
        fail,
        (reason) => {
          if (!signal.aborted) events.onRetry(reason)
        },
        source.local || compatibility ? undefined : events.onCacheUnavailable,
      )
      if (!video.src) return
    } else if (useHls) {
      await startHls()
    } else if (mpegtsType) {
      await startMpegts(mpegtsType)
    } else {
      if (!live && position > 0) {
        video.addEventListener(
          'loadedmetadata',
          () => {
            if (Number.isFinite(video.duration) && video.duration > position + 1) video.currentTime = position
          },
          { once: true, signal },
        )
      }
      video.src = address
    }
    if (!signal.aborted && events.shouldPlay() && video.paused && !video.error) await video.play()
  }

  start().catch((error) => {
    if (signal.aborted) return
    if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') events.onBusy(false)
    else fail(mediaError(video.error?.code, source.local))
  })

  return {
    native,
    get failed() {
      return failed
    },
    noteSeek(time: number) {
      if (hls) cache?.preload.noteSeek(time, hls.levels[hls.loadLevel]?.details)
    },
    setQuality(index: number) {
      cache?.preload.reset()
      if (hls && !signal.aborted) hls.nextLevel = index
    },
    setAudioTrack(index: number) {
      if (hls && !signal.aborted) hls.audioTrack = index
    },
    dispose() {
      if (disposed) return
      disposed = true
      controller.abort()
      hls?.destroy()
      teardownMpegts()
      video.pause()
      if (video.hasAttribute('src')) {
        video.removeAttribute('src')
        video.load()
      }
    },
  }
}
