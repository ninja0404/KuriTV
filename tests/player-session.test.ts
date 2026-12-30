import { EventEmitter } from 'node:events'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { attachPlayback } from '@kuritv/player-web'
import { detectMpegtsType } from '../packages/player-web/src/session'

const createHls = vi.fn()
const createMpegtsPlayer = vi.fn()
const isMpegtsSupported = vi.fn(() => true)
const startFastMp4 = vi.fn()
vi.mock('../packages/player-web/src/fastMp4', () => ({ startFastMp4 }))
vi.mock('hls.js', () => ({
  default: class {
    static isSupported = () => true
    static Events = {
      MANIFEST_PARSED: 'manifest',
      LEVEL_SWITCHED: 'levelSwitched',
      AUDIO_TRACKS_UPDATED: 'tracks',
      AUDIO_TRACK_SWITCHED: 'audio',
      BUFFER_APPENDED: 'buffer',
      ERROR: 'fault',
    }
    constructor(config: unknown) {
      return createHls(config)
    }
  },
}))
vi.mock('mpegts.js', () => ({
  default: {
    isSupported: () => isMpegtsSupported(),
    createPlayer: (mediaDataSource: unknown, config: unknown) => createMpegtsPlayer(mediaDataSource, config),
    Events: {
      ERROR: 'mpegts_error',
    },
    ErrorTypes: {
      NETWORK_ERROR: 'NetworkError',
      MEDIA_ERROR: 'MediaError',
      OTHER_ERROR: 'OtherError',
    },
    ErrorDetails: {
      NETWORK_EXCEPTION: 'Exception',
      NETWORK_STATUS_CODE_INVALID: 'HttpStatusCodeInvalid',
      NETWORK_TIMEOUT: 'ConnectingTimeout',
      NETWORK_UNRECOVERABLE_EARLY_EOF: 'UnrecoverableEarlyEof',
      MEDIA_MSE_ERROR: 'MediaMSEError',
      MEDIA_FORMAT_ERROR: 'FormatError',
      MEDIA_FORMAT_UNSUPPORTED: 'FormatUnsupported',
      MEDIA_CODEC_UNSUPPORTED: 'CodecUnsupported',
    },
  },
}))

function setup() {
  const video = Object.assign(new EventTarget(), {
    src: '',
    paused: true,
    playbackRate: 1,
    currentTime: 0,
    readyState: 0,
    duration: 120,
    buffered: { length: 1, start: (): number => 0, end: (): number => 0 },
    canPlayType: (): CanPlayTypeResult => '',
    play: vi.fn(async () => {}),
    pause: vi.fn(),
    load: vi.fn(),
    hasAttribute: () => !!video.src,
    removeAttribute: () => {
      video.src = ''
    },
  })
  const engine = Object.assign(new EventEmitter(), {
    levels: [{}],
    latestLevelDetails: { live: false },
    loadSource: vi.fn(),
    attachMedia: vi.fn(),
    stopLoad: vi.fn(),
    destroy: vi.fn(),
    config: { abrBandWidthFactor: 0.9, abrBandWidthUpFactor: 0.6 },
    audioTrack: 0,
    nextLevel: -1,
  })
  const mpegtsPlayer = Object.assign(new EventEmitter(), {
    attachMediaElement: vi.fn((el: { src: string }) => {
      el.src = 'blob:mpegts'
    }),
    detachMediaElement: vi.fn(() => {
      video.src = ''
    }),
    load: vi.fn(),
    unload: vi.fn(),
    pause: vi.fn(),
    play: vi.fn(async () => {}),
    destroy: vi.fn(),
  })
  createHls.mockReturnValue(engine)
  createMpegtsPlayer.mockReturnValue(mpegtsPlayer)
  isMpegtsSupported.mockReturnValue(true)
  const events = {
    shouldPlay: vi.fn(() => true),
    onBusy: vi.fn(),
    onError: vi.fn(),
    onRetry: vi.fn(),
    onLevels: vi.fn(),
    onLevelSwitched: vi.fn(),
    onAudioTracks: vi.fn(),
    onAudioTrack: vi.fn(),
  }
  function attach(flags: Partial<Parameters<typeof attachPlayback>[1]> = {}) {
    return attachPlayback(
      video as unknown as HTMLVideoElement,
      {
        address: '/media',
        position: 7,
        hls: false,
        segmented: false,
        live: false,
        compatibility: false,
        local: false,
        ...flags,
      },
      events,
    )
  }
  return { video, engine, mpegtsPlayer, events, attach }
}

describe('播放器媒体会话', () => {
  afterEach(() => {
    vi.clearAllMocks()
  })

  it('续播等定位后的首帧真正提交，等待中与释放后的旧帧不能撤下海报', () => {
    const { video, events, attach } = setup()
    const frames: (() => void)[] = []
    const cancel = vi.fn()
    Object.assign(video, {
      videoWidth: 1280,
      requestVideoFrameCallback: (callback: () => void) => frames.push(callback),
      cancelVideoFrameCallback: cancel,
    })
    const session = attach()
    video.paused = false
    video.dispatchEvent(new Event('loadstart'))
    video.dispatchEvent(new Event('loadedmetadata'))
    video.dispatchEvent(new Event('seeking'))
    expect(cancel).toHaveBeenCalledWith(1)
    video.readyState = 3
    video.dispatchEvent(new Event('seeked'))
    video.dispatchEvent(new Event('canplay'))
    frames[0]()
    expect(events.onBusy).not.toHaveBeenCalled()
    video.dispatchEvent(new Event('playing'))
    expect(events.onBusy).not.toHaveBeenCalled()
    video.dispatchEvent(new Event('waiting'))
    expect(cancel).toHaveBeenCalledWith(2)
    frames[1]()
    frames[2]()
    expect(events.onBusy).not.toHaveBeenCalledWith(false)
    video.dispatchEvent(new Event('playing'))
    expect(events.onBusy).toHaveBeenLastCalledWith(false)
    video.dispatchEvent(new Event('waiting'))
    video.dispatchEvent(new Event('playing'))
    expect(events.onBusy).toHaveBeenLastCalledWith(false)
    expect(frames).toHaveLength(3)
    session.dispose()
    events.onBusy.mockClear()
    const next = attach()
    video.dispatchEvent(new Event('playing'))
    next.dispose()
    expect(cancel).toHaveBeenCalledWith(4)
    frames[3]()
    expect(events.onBusy).not.toHaveBeenCalled()
  })

  it('没有视频帧回调时以起播为准，主动暂停时可以显示就绪画面', () => {
    const { video, events, attach } = setup()
    const session = attach()
    video.readyState = 3
    video.paused = false
    video.dispatchEvent(new Event('canplay'))
    expect(events.onBusy).not.toHaveBeenCalled()
    video.dispatchEvent(new Event('playing'))
    expect(events.onBusy).toHaveBeenCalledWith(false)
    session.dispose()
    events.onBusy.mockClear()
    events.shouldPlay.mockReturnValue(false)
    video.paused = true
    const paused = attach()
    video.dispatchEvent(new Event('canplay'))
    expect(events.onBusy).toHaveBeenCalledWith(false)
    paused.dispose()
  })

  it('原生播放只续播一次，暂停状态不抢播，重复释放不影响下个片源', () => {
    const { video, events, attach } = setup()
    video.canPlayType = () => 'probably'
    events.shouldPlay.mockReturnValue(false)
    const session = attach({ hls: true })
    expect(session.native).toBe(true)
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBe(7)
    video.currentTime = 15
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBe(15)
    expect(video.play).not.toHaveBeenCalled()
    session.dispose()
    expect(video.src).toBe('')
    video.src = '/next'
    session.dispose()
    video.dispatchEvent(new Event('canplay'))
    expect(video.src).toBe('/next')
    expect(events.onBusy).not.toHaveBeenCalled()
    expect(video.load).toHaveBeenCalledOnce()
  })

  it('播放被用户权限阻止或请求中断时不误报片源错误', async () => {
    for (const name of ['NotAllowedError', 'AbortError']) {
      const { video, events, attach } = setup()
      video.play.mockRejectedValueOnce(new DOMException('', name))
      const session = attach()
      await vi.waitFor(() => expect(events.onBusy).toHaveBeenCalledWith(false))
      expect(events.onError).not.toHaveBeenCalled()
      session.dispose()
    }
  })

  it('play 被拒绝但没有媒体错误时不推断地址、格式或网络故障', async () => {
    const { video, events, attach } = setup()
    video.play.mockRejectedValueOnce(new DOMException('private source', 'NotSupportedError'))
    const session = attach()
    await vi.waitFor(() => expect(events.onError).toHaveBeenCalledOnce())
    expect(events.onError.mock.calls[0][0]).toMatch(/重新加载/)
    expect(events.onError.mock.calls[0][0]).not.toMatch(/地址|格式|网络|private/)
    expect(session.failed).toBe(true)
    session.dispose()
  })

  it.each([401, 403, 404, 410, 444])('单路点播首段返回 HTTP %i 时终止重试并忽略迟到的回调', async (code) => {
    const { video, engine, events, attach } = setup()
    const session = attach({ hls: true })
    await vi.dynamicImportSettled()
    video.paused = false
    engine.emit('fault', '', {
      fatal: false,
      type: 'networkError',
      details: 'fragLoadError',
      response: { code },
      frag: { type: 'main' },
    })
    expect(session.failed).toBe(true)
    expect(engine.stopLoad).toHaveBeenCalledOnce()
    expect(video.pause).toHaveBeenCalledOnce()
    expect(events.onError.mock.calls[0][0]).toContain('HTTP ' + code)
    expect(events.onError.mock.calls[0][0]).toMatch(/切换片源/)
    engine.emit('fault', '', { fatal: true, type: 'mediaError' })
    video.dispatchEvent(new Event('waiting'))
    expect(events.onError).toHaveBeenCalledOnce()
    expect(events.onBusy).toHaveBeenLastCalledWith(false)
    session.dispose()
    expect(engine.destroy).toHaveBeenCalledOnce()
  })

  it('直播、备选画质、其他音轨和临时故障继续交给 HLS 处理', async () => {
    for (const live of [false, true]) {
      const { video, engine, events, attach } = setup()
      const session = attach({ hls: true, live })
      await vi.dynamicImportSettled()
      const fault = (code: number, type = 'main') =>
        engine.emit('fault', '', {
          fatal: false,
          type: 'networkError',
          details: 'fragLoadError',
          response: { code },
          frag: { type },
        })
      fault(502)
      fault(403, 'audio')
      if (live) fault(404)
      video.readyState = 4
      fault(403)
      video.readyState = 0
      engine.latestLevelDetails.live = true
      fault(410)
      engine.latestLevelDetails.live = false
      engine.levels.push({})
      fault(403)
      expect(session.failed).toBe(false)
      expect(events.onError).not.toHaveBeenCalled()
      expect(engine.stopLoad).not.toHaveBeenCalled()
      expect(video.pause).not.toHaveBeenCalled()
      session.dispose()
    }
  })

  it.each([
    ['manifestParsingError', /播放列表/],
    ['fragLoadTimeOut', /超时/],
  ] as const)('HLS 报告 %s 时区分清单解析与网络超时', async (details, expected) => {
    const { engine, events, attach } = setup()
    const session = attach({ hls: true })
    await vi.dynamicImportSettled()
    engine.emit('fault', '', { fatal: true, type: 'networkError', details })
    expect(events.onError.mock.calls[0][0]).toMatch(expected)
    session.dispose()
  })

  it('切源取消仍在加载的 HLS 和高速 MP4 模块', async () => {
    const { video, events, attach } = setup()
    attach({ hls: true }).dispose()
    attach({ segmented: true }).dispose()
    const current = attach({ address: '/next' })
    await vi.dynamicImportSettled()
    expect(createHls).not.toHaveBeenCalled()
    expect(startFastMp4).not.toHaveBeenCalled()
    expect(video.src).toBe('/next')
    expect(video.play).toHaveBeenCalledOnce()
    expect(events.onError).not.toHaveBeenCalled()
    current.dispose()
  })

  it.each([
    [false, 180],
    [true, 30],
  ] as const)('HLS 仅对点播延长回看窗口，直播为 %s', async (live, backBufferLength) => {
    const { attach } = setup()
    const session = attach({ hls: true, live })
    await vi.dynamicImportSettled()
    expect(createHls).toHaveBeenCalledWith(expect.objectContaining({ backBufferLength }))
    session.dispose()
  })

  it('HLS 默认用实测分片码率自适应，手选后变速和等待不会覆盖选择', async () => {
    const { video, engine, attach } = setup()
    const session = attach({ hls: true })
    await vi.dynamicImportSettled()
    engine.levels = [{ height: 720 }, { height: 1080 }]
    engine.emit('manifest', '', { levels: engine.levels })
    expect(createHls).toHaveBeenCalledWith(expect.objectContaining({ abrMaxWithRealBitrate: true }))
    expect(engine.nextLevel).toBe(-1)
    session.setQuality(1)
    video.paused = false
    video.playbackRate = 2
    video.dispatchEvent(new Event('ratechange'))
    video.dispatchEvent(new Event('waiting'))
    expect(engine.nextLevel).toBe(1)
    session.setQuality(-1)
    expect(engine.nextLevel).toBe(-1)
    session.dispose()
  })

  it('HLS 同流多码率通过 nextLevel 平滑切级并在 LEVEL_SWITCHED 回调新清晰度，释放后忽略迟到事件', async () => {
    const { engine, events, attach } = setup()
    const session = attach({ hls: true })
    await vi.dynamicImportSettled()
    engine.levels = [{ height: 720 }, { height: 1080 }, { bitrate: 2400000 }]
    engine.emit('manifest', '', { levels: engine.levels })
    session.setQuality(1)
    expect(engine.nextLevel).toBe(1)
    engine.emit('levelSwitched', '', { level: 1 })
    expect(events.onLevelSwitched).toHaveBeenLastCalledWith(1, '1080p')
    engine.emit('levelSwitched', '', { level: 2 })
    expect(events.onLevelSwitched).toHaveBeenLastCalledWith(2, '2400 kbps')
    session.dispose()
    engine.emit('levelSwitched', '', { level: 0 })
    expect(events.onLevelSwitched).toHaveBeenCalledTimes(2)
  })

  it('HLS 高速预缓冲时响应变速，透传清晰度、音轨并忽略非致命错误', async () => {
    const { video, events, engine, attach } = setup()
    video.playbackRate = 3
    const session = attach({ hls: true, compatibility: true })
    await vi.dynamicImportSettled()
    expect(createHls).toHaveBeenCalledWith(
      expect.objectContaining({
        startPosition: 7,
        maxBufferLength: 8,
        maxMaxBufferLength: 12,
        enableWorker: true,
      }),
    )
    expect(engine.config.abrBandWidthFactor).toBeCloseTo(0.3)
    video.dispatchEvent(new Event('canplay'))
    expect(events.onBusy).not.toHaveBeenCalled()
    expect(video.play).not.toHaveBeenCalled()
    engine.emit('manifest', '', { levels: [{ height: 1080 }, { bitrate: 500000 }] })
    engine.emit('tracks', '', { audioTracks: [{ name: '原声' }, { lang: 'zh' }] })
    engine.emit('audio', '', { id: 1 })
    engine.emit('fault', '', { fatal: false })
    expect(events.onLevels).toHaveBeenCalledWith(['1080p', '500 kbps'])
    expect(events.onAudioTracks).toHaveBeenCalledWith(['原声', 'zh'])
    expect(events.onAudioTrack).toHaveBeenCalledWith(1)
    expect(events.onError).not.toHaveBeenCalled()
    session.setQuality(1)
    session.setAudioTrack(1)
    expect(engine.nextLevel).toBe(1)
    expect(engine.audioTrack).toBe(1)
    video.playbackRate = 1
    video.dispatchEvent(new Event('ratechange'))
    await vi.waitFor(() => expect(video.play).toHaveBeenCalledOnce())
    expect(engine.config.abrBandWidthFactor).toBe(0.9)
    session.dispose()
    expect(engine.destroy).toHaveBeenCalledOnce()
  })

  it.each([
    { time: 0, start: 0.083333, end: 12, plays: 1 },
    { time: 0, start: 0.083333, end: 3, plays: 0 },
    { time: 0, start: 0.25, end: 12, plays: 0 },
    { time: 7, start: 7.083333, end: 20, plays: 0 },
  ])(
    '高速预缓冲只容许片头的小幅偏移，播放点 $time，缓冲 [$start, $end]',
    async ({ time, start, end, plays }) => {
      const { video, engine, attach } = setup()
      video.playbackRate = 2.5
      video.currentTime = time
      const session = attach({ hls: true, position: time })
      await vi.dynamicImportSettled()
      video.buffered.start = () => start
      video.buffered.end = () => end
      engine.emit('buffer')
      await vi.dynamicImportSettled()
      expect(video.play).toHaveBeenCalledTimes(plays)
      expect(video.currentTime).toBe(time)
      session.dispose()
    },
  )

  it('高速预缓冲完成时尊重最新暂停意图，直播不等待点播预缓冲', async () => {
    for (const live of [false, true]) {
      const { video, events, engine, attach } = setup()
      video.playbackRate = 3
      const session = attach({ hls: true, live })
      await vi.dynamicImportSettled()
      if (live) {
        expect(createHls).toHaveBeenLastCalledWith(expect.objectContaining({ startPosition: -1 }))
        expect(video.play).toHaveBeenCalledOnce()
      } else {
        events.shouldPlay.mockReturnValue(false)
        video.buffered.end = () => 12
        engine.emit('buffer')
        await vi.dynamicImportSettled()
        expect(video.play).not.toHaveBeenCalled()
        expect(events.onBusy).toHaveBeenCalledWith(false)
      }
      expect(engine.listenerCount('buffer')).toBe(0)
      session.dispose()
    }
  })

  it('预缓冲中退出或收到致命错误立即解除等待，延迟事件不能重启播放', async () => {
    for (const fatal of [false, true]) {
      const { video, events, engine, attach } = setup()
      video.playbackRate = 3
      const session = attach({ hls: true })
      await vi.dynamicImportSettled()
      expect(engine.listenerCount('buffer')).toBe(1)
      if (fatal) {
        engine.emit('fault', '', { fatal: true, type: 'networkError', response: { code: 403 } })
        expect(events.onError.mock.calls[0][0]).toMatch(/403/)
      } else session.dispose()
      expect(engine.listenerCount('buffer')).toBe(0)
      engine.emit('audio', '', { id: 1 })
      await vi.dynamicImportSettled()
      expect(video.play).not.toHaveBeenCalled()
      expect(events.onAudioTrack).not.toHaveBeenCalled()
      session.dispose()
      expect(engine.destroy).toHaveBeenCalledOnce()
    }
  })

  it('高速 MP4 透传续播位置，关闭后取消读取并忽略迟到的错误和重试', async () => {
    const { video, events, attach } = setup()
    startFastMp4.mockImplementationOnce(() => {
      video.src = 'blob:movie'
    })
    const session = attach({ segmented: true })
    await vi.dynamicImportSettled()
    const [, address, position, signal, fail, retry] = startFastMp4.mock.calls[0]
    expect([address, position]).toEqual(['/media', 7])
    expect(video.play).toHaveBeenCalledOnce()
    retry('超时')
    fail('中断', 35)
    expect(events.onError).toHaveBeenCalledWith('中断', 35)
    session.dispose()
    expect(signal.aborted).toBe(true)
    retry('迟到')
    fail('迟到', 45)
    expect(events.onError).toHaveBeenCalledOnce()
    expect(events.onRetry).toHaveBeenCalledOnce()
  })

  it('正确识别 FLV / MPEG-TS 流并忽略 query/hash 与非流媒体扩展名', () => {
    expect(detectMpegtsType(undefined, 'https://live.example.com/ch1.flv?token=abc#hd')).toBe('flv')
    expect(detectMpegtsType(undefined, 'https://live.example.com/ch1.TS?sign=1#top')).toBe('mpegts')
    expect(
      detectMpegtsType(
        undefined,
        '/api/media?url=https%3A%2F%2Flive.example.com%2Fstream.flv%3Fauth%3D1&token=xyz',
      ),
    ).toBe('flv')
    expect(detectMpegtsType('https://live.example.com/channel.ts?v=2', '/api/media?id=9')).toBe('mpegts')
    expect(detectMpegtsType('https://live.example.com/index.m3u8', '/api/media?url=a.ts')).toBeNull()
    expect(
      detectMpegtsType(undefined, '/api/media/index.m3u8?url=https%3A%2F%2Fcdn.test%2Flive.flv'),
    ).toBeNull()
    expect(detectMpegtsType(undefined, 'https://cdn.test/video.mp4?ref=live.flv')).toBeNull()
    expect(detectMpegtsType(undefined, '/media')).toBeNull()
  })

  it('FLV 直播通过 mpegts.js 播放，跳过点播续播定位', async () => {
    const { video, mpegtsPlayer, events, attach } = setup()
    const address = 'https://live.example.com/room.flv?token=abc#live'
    const session = attach({ address, live: true, position: 30 })
    expect(session.native).toBe(false)
    await vi.dynamicImportSettled()
    expect(createMpegtsPlayer).toHaveBeenCalledWith(
      { type: 'flv', isLive: true, url: address },
      expect.objectContaining({ isLive: true, enableStashBuffer: false }),
    )
    expect(mpegtsPlayer.attachMediaElement).toHaveBeenCalledWith(video)
    expect(mpegtsPlayer.load).toHaveBeenCalledOnce()
    expect(video.play).toHaveBeenCalledOnce()
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBe(0)
    expect(events.onError).not.toHaveBeenCalled()
    session.dispose()
  })

  it('裸 MPEG-TS 点播支持从 sourceUrl 探测并在元数据就绪后续播一次', async () => {
    const { video, mpegtsPlayer, attach } = setup()
    const session = attach({
      address: '/api/media?id=42',
      sourceUrl: 'https://vod.example.com/clip.ts?sig=1',
      live: false,
      position: 18,
    })
    expect(session.native).toBe(false)
    await vi.dynamicImportSettled()
    expect(createMpegtsPlayer).toHaveBeenCalledWith(
      { type: 'mpegts', isLive: false, url: '/api/media?id=42' },
      expect.objectContaining({ isLive: false, enableStashBuffer: true }),
    )
    expect(mpegtsPlayer.load).toHaveBeenCalledOnce()
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBe(18)
    video.currentTime = 40
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(video.currentTime).toBe(40)
    session.dispose()
  })

  it('HLS 与高速 MP4 优先级高于 mpegts.js 检测', async () => {
    const { attach } = setup()
    const hlsSession = attach({
      address: 'https://live.example.com/stream.ts',
      hls: true,
    })
    const fastSession = attach({
      address: 'https://vod.example.com/stream.ts',
      segmented: true,
    })
    await vi.dynamicImportSettled()
    expect(createMpegtsPlayer).not.toHaveBeenCalled()
    expect(createHls).toHaveBeenCalledOnce()
    expect(startFastMp4).toHaveBeenCalledOnce()
    hlsSession.dispose()
    fastSession.dispose()
  })

  it('浏览器不支持 mpegts.js 时报清晰中文错误且不启动播放', async () => {
    const { video, events, attach } = setup()
    isMpegtsSupported.mockReturnValueOnce(false)
    const session = attach({ address: 'https://live.example.com/stream.flv', live: true })
    await vi.dynamicImportSettled()
    expect(createMpegtsPlayer).not.toHaveBeenCalled()
    expect(video.play).not.toHaveBeenCalled()
    expect(session.failed).toBe(true)
    expect(events.onError).toHaveBeenCalledOnce()
    expect(events.onError.mock.calls[0][0]).toMatch(/FLV \/ MPEG-TS/)
    session.dispose()
  })

  it.each([
    ['NetworkError', 'HttpStatusCodeInvalid', { code: 403 }, /拒绝访问.*HTTP 403/],
    ['NetworkError', 'ConnectingTimeout', undefined, /超时/],
    ['NetworkError', 'UnrecoverableEarlyEof', undefined, /连接中断/],
    ['MediaError', 'CodecUnsupported', undefined, /编码/],
    ['MediaError', 'FormatError', undefined, /格式/],
    ['MediaError', 'MediaMSEError', undefined, /解码缓冲/],
  ] as const)(
    'mpegts.js 报告致命错误 %s/%s 时通知上层、完整卸载并忽略后续错误',
    async (type, detail, info, expected) => {
      const { mpegtsPlayer, events, attach } = setup()
      const session = attach({ address: 'https://live.example.com/ch.flv', live: true })
      await vi.dynamicImportSettled()
      expect(mpegtsPlayer.listenerCount('mpegts_error')).toBe(1)
      mpegtsPlayer.emit('mpegts_error', type, detail, info)
      expect(session.failed).toBe(true)
      expect(events.onError).toHaveBeenCalledOnce()
      expect(events.onError.mock.calls[0][0]).toMatch(expected)
      expect(mpegtsPlayer.listenerCount('mpegts_error')).toBe(0)
      expect(mpegtsPlayer.pause).toHaveBeenCalledOnce()
      expect(mpegtsPlayer.unload).toHaveBeenCalledOnce()
      expect(mpegtsPlayer.detachMediaElement).toHaveBeenCalledOnce()
      expect(mpegtsPlayer.destroy).toHaveBeenCalledOnce()
      mpegtsPlayer.emit('mpegts_error', 'MediaError', 'FormatError')
      expect(events.onError).toHaveBeenCalledOnce()
      session.dispose()
      expect(mpegtsPlayer.destroy).toHaveBeenCalledOnce()
    },
  )

  it('切源中止 mpegts.js 懒加载，已创建实例释放时按序清理且不影响后续会话', async () => {
    const { video, mpegtsPlayer, events, attach } = setup()
    attach({ address: 'https://live.example.com/aborted.flv', live: true }).dispose()
    await vi.dynamicImportSettled()
    expect(createMpegtsPlayer).not.toHaveBeenCalled()

    const order: string[] = []
    mpegtsPlayer.pause.mockImplementation(() => order.push('pause'))
    mpegtsPlayer.unload.mockImplementation(() => order.push('unload'))
    mpegtsPlayer.detachMediaElement.mockImplementation(() => {
      order.push('detach')
      video.src = ''
    })
    mpegtsPlayer.destroy.mockImplementation(() => order.push('destroy'))

    const active = attach({ address: 'https://live.example.com/active.ts', live: true })
    await vi.dynamicImportSettled()
    expect(mpegtsPlayer.listenerCount('mpegts_error')).toBe(1)
    active.dispose()
    expect(order).toEqual(['pause', 'unload', 'detach', 'destroy'])
    expect(mpegtsPlayer.listenerCount('mpegts_error')).toBe(0)

    const next = attach({ address: '/next.mp4' })
    expect(video.src).toBe('/next.mp4')
    active.dispose()
    expect(video.src).toBe('/next.mp4')
    expect(mpegtsPlayer.destroy).toHaveBeenCalledOnce()
    expect(events.onError).not.toHaveBeenCalled()
    next.dispose()
  })
})
