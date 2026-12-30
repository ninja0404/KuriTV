import { act, createElement, useRef, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, external, type Film, type PlatformAdapter } from '@kuritv/core'
import { attachPlayback, type PlaybackSession, type PlaybackEventHandlers } from '@kuritv/player-web'
import { RuntimeContext } from '../packages/ui-web/src/runtime'
import { usePlaybackPlan, type ResolvedStreamChoice } from '../packages/ui-web/src/player/usePlaybackPlan'
import { createSessionEventDelegate, waitForStandbyReady } from '../packages/player-web/src/dualSlotPlayer'
import { useSeamlessSwap } from '../packages/ui-web/src/player/useSeamlessSwap'

vi.mock('../packages/player-web/src/session', () => ({
  attachPlayback: vi.fn(),
}))

function createMockVideo(overrides: Partial<Record<string, unknown>> = {}) {
  const target = Object.assign(new EventTarget(), {
    src: '',
    paused: false,
    muted: false,
    volume: 0.8,
    currentTime: 12,
    duration: 120,
    readyState: 4,
    seeking: false,
    playbackRate: 1,
    defaultPlaybackRate: 1,
    loop: false,
    videoWidth: 1920,
    videoHeight: 1080,
    error: null as MediaError | null,
    buffered: { length: 1, start: () => 0, end: () => 60 },
    play: vi.fn(async function (this: { paused: boolean }) {
      this.paused = false
    }),
    pause: vi.fn(function (this: { paused: boolean }) {
      this.paused = true
    }),
    load: vi.fn(),
    hasAttribute: () => false,
    removeAttribute: vi.fn(),
    ...overrides,
  })
  return target as unknown as HTMLVideoElement & {
    readyState: number
    play: ReturnType<typeof vi.fn>
    pause: ReturnType<typeof vi.fn>
  }
}

function startActive(swap: ReturnType<typeof useSeamlessSwap>, session: PlaybackSession) {
  vi.mocked(attachPlayback).mockReturnValueOnce(session)
  swap.synchronize(
    {
      sourceUrl: 'https://sd.test/1.m3u8',
      address: '/api/media?url=https://sd.test/1.m3u8',
      hls: true,
      live: false,
      compatibility: false,
      segmented: false,
      position: 0,
      local: false,
    },
    0,
    vi.fn(),
  )
  vi.mocked(attachPlayback).mockClear()
}

function series(id: string): Film {
  return {
    ...external('热切测试剧', [{ name: '第1集', url: `https://${id}.test/1.m3u8` }], 'link'),
    key: id,
    year: '2026',
    source: { kind: 'cms', name: id, url: `https://${id}.test/api` },
  }
}

async function mountReactHarness<T>(renderView: () => { value: T; node?: ReactNode }) {
  const makeNode = (nodeType: number, tagName = 'DIV') => ({
    nodeType,
    tagName,
    nodeName: tagName,
    style: {},
    childNodes: [] as unknown[],
    firstChild: null,
    setAttribute() {},
    addEventListener() {},
    removeEventListener() {},
    appendChild() {},
    removeChild() {},
    insertBefore() {},
  })
  const matchMedia = vi.fn(() => ({ matches: false }))
  const win = Object.assign(
    {
      HTMLIFrameElement: class {},
      matchMedia,
      setTimeout: (...args: Parameters<typeof setTimeout>) => globalThis.setTimeout(...args),
      clearTimeout: (...args: Parameters<typeof clearTimeout>) => globalThis.clearTimeout(...args),
    },
    globalThis,
  )
  const doc = {
    ...makeNode(9, '#document'),
    ownerDocument: null,
    defaultView: win,
    documentElement: makeNode(1, 'HTML'),
    createElement: (tag: string) => makeNode(1, tag.toUpperCase()),
    activeElement: null,
  }
  const container = { ...makeNode(1, 'DIV'), ownerDocument: doc }
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', doc)

  const { createRoot } = await import('react-dom/client')
  let latest!: T
  function Host() {
    const out = renderView()
    latest = out.value
    return out.node ?? null
  }
  const root = createRoot(container as unknown as Element)
  await act(async () => {
    root.render(createElement(Host))
  })
  return {
    matchMedia,
    get current() {
      return latest
    },
    async rerender() {
      await act(async () => {
        root.render(createElement(Host))
      })
    },
    async unmount() {
      await act(async () => {
        root.unmount()
      })
    },
  }
}

describe('无缝双槽位热切核心逻辑', () => {
  afterEach(() => {
    vi.clearAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('事件代理支持从预热态无感转正至活跃态并在静音后屏蔽迟到回调', () => {
    const warmErr = vi.fn()
    const warmLevels = vi.fn()
    const activeErr = vi.fn()
    const activeLevels = vi.fn()
    const delegate = createSessionEventDelegate({
      shouldPlay: () => true,
      onBusy: vi.fn(),
      onError: warmErr,
      onRetry: vi.fn(),
      onLevels: warmLevels,
      onAudioTracks: vi.fn(),
      onAudioTrack: vi.fn(),
    })

    delegate.events.onLevels(['1080p'])
    delegate.events.onError('warmup-fail')
    expect(warmLevels).toHaveBeenCalledWith(['1080p'])
    expect(warmErr).toHaveBeenCalledWith('warmup-fail', undefined)

    delegate.promote({
      shouldPlay: () => false,
      onBusy: vi.fn(),
      onError: activeErr,
      onRetry: vi.fn(),
      onLevels: activeLevels,
      onAudioTracks: vi.fn(),
      onAudioTrack: vi.fn(),
    })
    expect(delegate.events.shouldPlay()).toBe(false)
    delegate.events.onLevels(['720p'])
    delegate.events.onError('active-fail', 42)
    expect(activeLevels).toHaveBeenCalledWith(['720p'])
    expect(activeErr).toHaveBeenCalledWith('active-fail', 42)
    expect(warmErr).toHaveBeenCalledOnce()

    delegate.silence()
    delegate.events.onError('late-fail')
    expect(activeErr).toHaveBeenCalledOnce()
  })

  it('waitForStandbyReady 在播放态等待缓冲就绪并追平时间差后确认播放', async () => {
    const standby = createMockVideo({
      paused: true,
      readyState: 1,
      currentTime: 5,
      duration: 120,
    })
    const controller = new AbortController()
    const readyPromise = waitForStandbyReady(standby, {
      live: false,
      getActiveState: () => ({ paused: false, currentTime: 12 }),
      signal: controller.signal,
      timeoutMs: 5000,
      sessionError: new Promise<never>(() => {}),
    })

    standby.readyState = 3
    standby.dispatchEvent(new Event('canplay'))
    await Promise.resolve()
    await Promise.resolve()

    expect(standby.currentTime).toBeCloseTo(12.15, 2)
    standby.dispatchEvent(new Event('seeked'))
    await vi.waitFor(() => expect(standby.play).toHaveBeenCalledOnce())
    standby.currentTime = 12.3
    standby.dispatchEvent(new Event('timeupdate'))

    await expect(readyPromise).resolves.toBeUndefined()
    expect(standby.paused).toBe(false)
  })

  it('waitForStandbyReady 在暂停态保持暂停并精确 seek 对齐到当前进度', async () => {
    const standby = createMockVideo({
      paused: true,
      readyState: 3,
      currentTime: 0,
      duration: 120,
    })
    const readyPromise = waitForStandbyReady(standby, {
      live: false,
      getActiveState: () => ({ paused: true, currentTime: 33.5 }),
      signal: new AbortController().signal,
      timeoutMs: 5000,
      sessionError: new Promise<never>(() => {}),
    })

    await Promise.resolve()
    expect(standby.currentTime).toBe(33.5)
    standby.dispatchEvent(new Event('seeked'))

    await expect(readyPromise).resolves.toBeUndefined()
    expect(standby.play).not.toHaveBeenCalled()
    expect(standby.paused).toBe(true)
  })

  it('waitForStandbyReady 在超时、会话出错或主动中止时立即失败并解绑', async () => {
    vi.useFakeTimers()
    const standby = createMockVideo({ readyState: 0, paused: true })
    const timeoutRun = waitForStandbyReady(standby, {
      live: false,
      getActiveState: () => ({ paused: false, currentTime: 0 }),
      signal: new AbortController().signal,
      timeoutMs: 1200,
      sessionError: new Promise<never>(() => {}),
    })
    const timeoutExpect = expect(timeoutRun).rejects.toThrow(/超时/)
    await vi.advanceTimersByTimeAsync(1250)
    await timeoutExpect

    const aborted = new AbortController()
    const abortRun = waitForStandbyReady(standby, {
      live: false,
      getActiveState: () => ({ paused: false, currentTime: 0 }),
      signal: aborted.signal,
      timeoutMs: 5000,
      sessionError: new Promise<never>(() => {}),
    })
    aborted.abort()
    await expect(abortRun).rejects.toThrow()
  })

  it('usePlaybackPlan.resolveChoice 只读解析不修改当前状态，commitChoice 原子提交且不触发二次 selectStream', async () => {
    const sd = series('sd')
    const hd = series('hd')
    const group = [sd, hd]
    const sources = [sd.source, hd.source]
    const client = createClient({} as PlatformAdapter, '/api', vi.fn())
    client.inspectStream = vi.fn(async () => [])
    client.streamHeights = (url) => (url.includes('hd.test') ? [1080] : [720])
    client.streamVariant = (url, height) =>
      client.streamHeights(url).includes(height) ? `${url}?h=${height}` : undefined
    const selectStream = vi.fn(async (urls: string[], _signal: AbortSignal, _hints, target?: number) => {
      if (target === 1080) return urls.find((u) => u.includes('hd.test'))
      return urls.find((u) => u.includes('sd.test'))
    })
    client.selectStream = selectStream

    let planRef!: ReturnType<typeof usePlaybackPlan>
    function Probe() {
      planRef = usePlaybackPlan(group, undefined, sources)
      return null
    }
    const harness = await mountReactHarness(() => ({
      value: null,
      node: createElement(RuntimeContext.Provider, { value: client }, createElement(Probe)),
    }))

    try {
      expect(planRef.url).toBe('https://sd.test/1.m3u8')
      const callsBefore = selectStream.mock.calls.length

      const missing = await planRef.resolveChoice('quality', 2160, new AbortController().signal)
      expect(missing).toBeNull()
      expect(planRef.url).toBe('https://sd.test/1.m3u8')
      expect(planRef.choice.height).toBeUndefined()

      const resolved = await planRef.resolveChoice('quality', 1080, new AbortController().signal)
      expect(resolved?.url).toBe('https://hd.test/1.m3u8?h=1080')
      expect(planRef.url).toBe('https://sd.test/1.m3u8')

      const callsAfterResolve = selectStream.mock.calls.length
      await act(async () => {
        planRef.commitChoice(resolved!)
      })
      expect(planRef.url).toBe('https://hd.test/1.m3u8?h=1080')
      expect(planRef.choice.height).toBe(1080)
      expect(selectStream.mock.calls.length).toBe(callsAfterResolve)
      expect(callsAfterResolve).toBeGreaterThanOrEqual(callsBefore)
    } finally {
      await harness.unmount()
    }
  })

  it('useSeamlessSwap 完成双槽位后台预热、单帧音频交接、波浪转场与 600ms 后旧槽释放，失败时 100% 零打断回滚', async () => {
    const slot0Video = createMockVideo({ currentTime: 25, paused: false, volume: 0.78, muted: false })
    const slot1Video = createMockVideo({
      currentTime: 25.2,
      paused: true,
      readyState: 1,
      volume: 0,
      muted: true,
    })
    const oldSession: PlaybackSession = {
      native: true,
      failed: false,
      noteSeek: vi.fn(),
      setQuality: vi.fn(),
      setAudioTrack: vi.fn(),
      dispose: vi.fn(),
    }
    const createdSessions: Array<{
      video: HTMLVideoElement
      events: PlaybackEventHandlers
      session: PlaybackSession
    }> = []

    vi.mocked(attachPlayback).mockImplementation((video, _source, events) => {
      const session: PlaybackSession = {
        native: true,
        failed: false,
        noteSeek: vi.fn(),
        setQuality: vi.fn(),
        setAudioTrack: vi.fn(),
        dispose: vi.fn(),
      }
      createdSessions.push({ video, events, session })
      return session
    })

    const hdFilm = series('hd')
    const hdRoute = { film: hdFilm, line: 0, ep: 0, url: 'https://hd.test/1.m3u8', height: 1080 }
    const commitChoice = vi.fn()
    const onPromoted = vi.fn()
    let resolveImpl = vi.fn(
      async (
        _kind: 'lines' | 'quality',
        _value: number | undefined,
        _signal: AbortSignal,
      ): Promise<ResolvedStreamChoice | null> => ({
        choice: { index: 0, height: 1080, failed: [] },
        route: hdRoute,
        url: 'https://hd.test/1.m3u8',
      }),
    )
    let currentUrl = 'https://sd.test/1.m3u8'

    const harness = await mountReactHarness(() => {
      const videoRef = useRef<HTMLVideoElement | null>(slot0Video)
      const sessionRef = useRef<PlaybackSession | null>(oldSession)
      const keepPausedRef = useRef(false)
      const speedRef = useRef(1.25)
      const volRef = useRef(0.78)
      const repeatRef = useRef(false)
      const swap = useSeamlessSwap({
        live: false,
        currentUrl,
        media: (u) => '/api/media?url=' + encodeURIComponent(u),
        computeSegmented: () => false,
        resolveChoice: (...args) => resolveImpl(...args),
        commitChoice,
        videoRef,
        sessionRef,
        keepPausedRef,
        speedRef,
        volRef,
        repeatRef,
        buildActiveEvents: () => ({
          shouldPlay: () => true,
          onBusy: vi.fn(),
          onError: vi.fn(),
          onRetry: vi.fn(),
          onLevels: vi.fn(),
          onAudioTracks: vi.fn(),
          onAudioTrack: vi.fn(),
        }),
        onPromoted,
        timeoutMs: 2000,
      })
      return { value: { swap, videoRef, sessionRef } }
    })

    try {
      harness.current.swap.slotRefCallbacks[0](slot0Video)
      startActive(harness.current.swap, oldSession)

      await act(async () => {
        harness.current.swap.startSwap({
          kind: 'quality',
          value: 1080,
          label: '1080P 蓝光',
          fallbackUnit: '画质',
          target: { kind: 'quality', value: 1080 },
        })
      })

      expect(harness.current.swap.activeSlot).toBe(0)
      expect(harness.current.swap.notice).toMatchObject({ kind: 'preparing', label: '1080P 蓝光' })
      expect(harness.current.swap.warmingSlot?.slot).toBe(1)
      expect(oldSession.dispose).not.toHaveBeenCalled()
      expect(slot0Video.muted).toBe(false)

      await act(async () => {
        harness.current.swap.slotRefCallbacks[1](slot1Video)
      })
      expect(attachPlayback).toHaveBeenCalledOnce()
      expect(slot1Video.muted).toBe(true)
      expect(slot1Video.playbackRate).toBe(1.25)

      await act(async () => {
        slot1Video.readyState = 3
        slot1Video.dispatchEvent(new Event('canplay'))
      })
      await vi.waitFor(() => expect(slot1Video.play).toHaveBeenCalledOnce())
      await act(async () => {
        slot1Video.currentTime = 25.3
        slot1Video.dispatchEvent(new Event('timeupdate'))
        await new Promise((r) => setTimeout(r, 20))
      })

      expect(harness.current.swap.activeSlot).toBe(1)
      expect(harness.current.videoRef.current).toBe(slot1Video)
      expect(slot1Video.muted).toBe(false)
      expect(slot1Video.volume).toBe(0.78)
      expect(slot0Video.muted).toBe(true)
      expect(slot0Video.volume).toBe(0)
      const restarted = vi.fn()
      harness.current.swap.synchronize(
        {
          sourceUrl: hdRoute.url,
          address: '/api/media?url=' + encodeURIComponent(hdRoute.url),
          hls: true,
          live: false,
          compatibility: false,
          segmented: false,
          position: 0,
          local: false,
        },
        0,
        restarted,
      )
      expect(restarted).not.toHaveBeenCalled()
      expect(attachPlayback).toHaveBeenCalledOnce()
      expect(harness.current.sessionRef.current).toBe(createdSessions[0].session)
      expect(harness.current.swap.retiringSlot?.slot).toBe(0)
      expect(harness.current.swap.reveal).toMatchObject({ mode: 'reveal', slot: 1, reduced: false })
      expect(harness.current.swap.notice).toMatchObject({ kind: 'succeeded', label: '1080P 蓝光' })
      expect(commitChoice).toHaveBeenCalledOnce()
      expect(onPromoted).toHaveBeenCalledOnce()
      expect(oldSession.dispose).not.toHaveBeenCalled()

      await act(async () => {
        await new Promise((r) => setTimeout(r, 640))
      })
      expect(oldSession.dispose).toHaveBeenCalledOnce()
      expect(harness.current.swap.retiringSlot).toBeNull()
      expect(harness.current.swap.reveal).toBeNull()

      currentUrl = 'https://hd.test/1.m3u8'
      await harness.rerender()
      const badSlot0Video = createMockVideo({ readyState: 0, paused: true, muted: true, volume: 0 })
      resolveImpl = vi.fn(async () => ({
        choice: { index: 0, height: 2160, failed: [] },
        route: { film: hdFilm, line: 0, ep: 0, url: 'https://broken-4k.test/1.m3u8', height: 2160 },
        url: 'https://broken-4k.test/1.m3u8',
      }))

      await act(async () => {
        harness.current.swap.startSwap({
          kind: 'quality',
          value: 2160,
          label: '4K 超清',
          fallbackUnit: '画质',
        })
      })
      await act(async () => {
        harness.current.swap.slotRefCallbacks[0](badSlot0Video)
      })
      const failedWarmup = createdSessions[1]
      expect(failedWarmup).toBeDefined()
      await act(async () => {
        failedWarmup.events.onError('HTTP 403')
        await Promise.resolve()
      })

      expect(failedWarmup.session.dispose).toHaveBeenCalledOnce()
      expect(harness.current.swap.activeSlot).toBe(1)
      expect(harness.current.swap.warmingSlot).toBeNull()
      expect(slot1Video.muted).toBe(false)
      expect(slot1Video.paused).toBe(false)
      expect(commitChoice).toHaveBeenCalledOnce()
      expect(harness.current.swap.notice).toMatchObject({
        kind: 'failed',
        message: '4K 超清 暂不可用，已保持当前画质继续播放',
      })
    } finally {
      await harness.unmount()
      expect(createdSessions[0].session.dispose).toHaveBeenCalledOnce()
      expect(createdSessions[1].session.dispose).toHaveBeenCalledOnce()
    }
  })

  it('同 URL 解析命中直接平滑更新选中态不触发预热；预热中途改切立即中止旧会话无竞态', async () => {
    const slot0Video = createMockVideo({ currentTime: 10, paused: false })
    const oldSession: PlaybackSession = {
      native: true,
      failed: false,
      noteSeek: vi.fn(),
      setQuality: vi.fn(),
      setAudioTrack: vi.fn(),
      dispose: vi.fn(),
    }
    const warmupSessions: PlaybackSession[] = []
    vi.mocked(attachPlayback).mockImplementation(() => {
      const s: PlaybackSession = {
        native: true,
        failed: false,
        noteSeek: vi.fn(),
        setQuality: vi.fn(),
        setAudioTrack: vi.fn(),
        dispose: vi.fn(),
      }
      warmupSessions.push(s)
      return s
    })

    const film = series('same')
    const sameRoute = { film, line: 0, ep: 0, url: 'https://same.test/1.m3u8', height: 1080 }
    const otherRoute = { film, line: 0, ep: 0, url: 'https://other.test/1.m3u8', height: 2160 }
    const thirdRoute = { film, line: 0, ep: 0, url: 'https://third.test/1.m3u8', height: 720 }
    const commitChoice = vi.fn()
    const signals: AbortSignal[] = []
    let mode: 'same' | 'slow-4k' | 'fast-720' = 'same'

    const harness = await mountReactHarness(() => {
      const videoRef = useRef<HTMLVideoElement | null>(slot0Video)
      const sessionRef = useRef<PlaybackSession | null>(oldSession)
      const keepPausedRef = useRef(false)
      const speedRef = useRef(1)
      const volRef = useRef(0.8)
      const repeatRef = useRef(false)
      return {
        value: useSeamlessSwap({
          live: false,
          currentUrl: 'https://same.test/1.m3u8',
          media: (u) => u,
          computeSegmented: () => false,
          resolveChoice: async (_kind, _val, signal) => {
            signals.push(signal)
            if (mode === 'same') {
              return { choice: { index: 0, height: 1080, failed: [] }, route: sameRoute, url: sameRoute.url }
            }
            if (mode === 'slow-4k') {
              return {
                choice: { index: 0, height: 2160, failed: [] },
                route: otherRoute,
                url: otherRoute.url,
              }
            }
            return { choice: { index: 0, height: 720, failed: [] }, route: thirdRoute, url: thirdRoute.url }
          },
          commitChoice,
          videoRef,
          sessionRef,
          keepPausedRef,
          speedRef,
          volRef,
          repeatRef,
          buildActiveEvents: () => ({
            shouldPlay: () => true,
            onBusy: vi.fn(),
            onError: vi.fn(),
            onRetry: vi.fn(),
            onLevels: vi.fn(),
            onAudioTracks: vi.fn(),
            onAudioTrack: vi.fn(),
          }),
          onPromoted: vi.fn(),
        }),
      }
    })

    try {
      harness.current.slotRefCallbacks[0](slot0Video)
      startActive(harness.current, oldSession)

      await act(async () => {
        harness.current.startSwap({
          kind: 'quality',
          value: 1080,
          label: '1080P 蓝光',
          fallbackUnit: '画质',
        })
      })
      expect(commitChoice).toHaveBeenCalledOnce()
      expect(attachPlayback).not.toHaveBeenCalled()
      expect(harness.current.activeSlot).toBe(0)

      mode = 'slow-4k'
      await act(async () => {
        harness.current.startSwap({
          kind: 'quality',
          value: 2160,
          label: '4K 超清',
          fallbackUnit: '画质',
        })
      })
      const slowStandby = createMockVideo({ readyState: 0, paused: true, muted: true })
      await act(async () => {
        harness.current.slotRefCallbacks[1](slowStandby)
      })
      expect(warmupSessions).toHaveLength(1)

      mode = 'fast-720'
      await act(async () => {
        harness.current.startSwap({
          kind: 'quality',
          value: 720,
          label: '720P 高清',
          fallbackUnit: '画质',
        })
      })
      expect(signals[1].aborted).toBe(true)
      expect(warmupSessions[0].dispose).toHaveBeenCalledOnce()
      expect(harness.current.notice).toMatchObject({ kind: 'preparing', label: '720P 高清' })

      await act(async () => {
        harness.current.cancelSwap(true)
      })
      expect(signals[2].aborted).toBe(true)
      expect(harness.current.notice).toBeNull()
      expect(harness.current.warmingSlot).toBeNull()
      expect(oldSession.dispose).not.toHaveBeenCalled()
    } finally {
      await harness.unmount()
    }
  })

  it('prefers-reduced-motion 开启时降级为极简淡入并缩短旧槽清理至 240ms', async () => {
    const slot0Video = createMockVideo({ currentTime: 10, paused: true })
    const slot1Video = createMockVideo({ currentTime: 10, paused: true, readyState: 3, muted: true })
    const oldSession: PlaybackSession = {
      native: true,
      failed: false,
      noteSeek: vi.fn(),
      setQuality: vi.fn(),
      setAudioTrack: vi.fn(),
      dispose: vi.fn(),
    }
    vi.mocked(attachPlayback).mockReturnValue({
      native: true,
      failed: false,
      noteSeek: vi.fn(),
      setQuality: vi.fn(),
      setAudioTrack: vi.fn(),
      dispose: vi.fn(),
    })

    const film = series('reduced')
    const hdRoute = { film, line: 0, ep: 0, url: 'https://hd.test/1.m3u8', height: 1080 }
    const harness = await mountReactHarness(() => {
      const videoRef = useRef<HTMLVideoElement | null>(slot0Video)
      const sessionRef = useRef<PlaybackSession | null>(oldSession)
      const keepPausedRef = useRef(true)
      const speedRef = useRef(1)
      const volRef = useRef(0.8)
      const repeatRef = useRef(false)
      return {
        value: useSeamlessSwap({
          live: false,
          currentUrl: 'https://sd.test/1.m3u8',
          media: (u) => u,
          computeSegmented: () => false,
          resolveChoice: async () => ({
            choice: { index: 0, height: 1080, failed: [] },
            route: hdRoute,
            url: hdRoute.url,
          }),
          commitChoice: vi.fn(),
          videoRef,
          sessionRef,
          keepPausedRef,
          speedRef,
          volRef,
          repeatRef,
          buildActiveEvents: () => ({
            shouldPlay: () => false,
            onBusy: vi.fn(),
            onError: vi.fn(),
            onRetry: vi.fn(),
            onLevels: vi.fn(),
            onAudioTracks: vi.fn(),
            onAudioTrack: vi.fn(),
          }),
          onPromoted: vi.fn(),
        }),
      }
    })

    try {
      harness.matchMedia.mockReturnValue({ matches: true })
      harness.current.slotRefCallbacks[0](slot0Video)
      startActive(harness.current, oldSession)

      await act(async () => {
        harness.current.startSwap({
          kind: 'quality',
          value: 1080,
          label: '1080P 蓝光',
          fallbackUnit: '画质',
        })
      })
      await act(async () => {
        harness.current.slotRefCallbacks[1](slot1Video)
      })
      await act(async () => {
        slot1Video.dispatchEvent(new Event('canplay'))
        await Promise.resolve()
      })

      expect(harness.current.reveal).toMatchObject({ mode: 'reveal', slot: 1, reduced: true })
      await act(async () => {
        await new Promise((r) => setTimeout(r, 280))
      })
      expect(oldSession.dispose).toHaveBeenCalledOnce()
      expect(harness.current.retiringSlot).toBeNull()
    } finally {
      await harness.unmount()
    }
  })
})
