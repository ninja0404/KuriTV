import { EventEmitter } from 'node:events'
import { createElement, useEffect, useState } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createClient, external, type Client, type PlatformAdapter } from '@kuritv/core'
import { attachPlayback } from '@kuritv/player-web'
import { createAssRenderer } from '@kuritv/player-web/ass'
import { RuntimeContext } from '../packages/ui-web/src/runtime'
import { usePlaybackPlan } from '../packages/ui-web/src/player/usePlaybackPlan'
import { useAssRenderer, useSubtitles } from '../packages/ui-web/src/player/Subtitles'

const createPlayer = vi.fn()
vi.mock('mpegts.js', () => ({
  default: {
    isSupported: () => true,
    createPlayer: () => createPlayer(),
    Events: { ERROR: 'fault' },
    ErrorTypes: { NETWORK_ERROR: 'network' },
    ErrorDetails: {},
  },
}))
vi.mock('react', async (actual) => ({ ...(await actual<typeof import('react')>()), useEffect: vi.fn() }))
vi.mock('@kuritv/player-web/ass', () => ({ supportsAssRenderer: () => true, createAssRenderer: vi.fn() }))
vi.mock('../packages/ui-web/src/components', () => ({ Icon: () => null }))

afterEach(() => {
  vi.clearAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('FLV 故障切源时在引擎清空视频前保存当前播放位置', async () => {
  const video = Object.assign(new EventTarget(), {
    currentTime: 123,
    paused: true,
    hasAttribute: () => false,
    pause: vi.fn(),
  })
  const engine = Object.assign(new EventEmitter(), {
    pause: vi.fn(),
    unload: vi.fn(),
    destroy: vi.fn(),
    load: vi.fn(),
    attachMediaElement: vi.fn(),
    detachMediaElement: () => {
      video.currentTime = 0
    },
  })
  createPlayer.mockReturnValue(engine)
  const onError = vi.fn()
  const session = attachPlayback(
    video as unknown as HTMLVideoElement,
    {
      address: '/video.flv',
      position: 7,
      hls: false,
      segmented: false,
      compatibility: false,
      live: false,
      local: false,
    },
    {
      shouldPlay: () => false,
      onError,
      onBusy: vi.fn(),
      onRetry: vi.fn(),
      onLevels: vi.fn(),
      onAudioTrack: vi.fn(),
      onAudioTracks: vi.fn(),
    },
  )
  await vi.dynamicImportSettled()
  engine.emit('fault', 'network', 'http', { code: 403 })
  expect(video.currentTime).toBe(0)
  expect(onError).toHaveBeenCalledWith(expect.stringContaining('403'), 123)
  session.dispose()
})

function runEffects() {
  const cleanup = vi.mocked(useEffect).mock.calls.map(([effect]) => effect())
  return () => cleanup.forEach((stop) => stop?.())
}

it.each([0.5, -0.5])('ASS 字幕延后 %s 秒时，渲染时钟按相反方向移动', async (offset) => {
  const setOffset = vi.fn()
  vi.mocked(createAssRenderer).mockResolvedValue({
    setOffset,
    setTrack: vi.fn(),
    setVisible: vi.fn(),
    dispose: vi.fn(),
  })
  function View() {
    const subtitles = useSubtitles(vi.fn())
    useAssRenderer(
      { current: {} as HTMLVideoElement },
      { ...subtitles, ass: { content: 'test' }, offset },
      0,
      vi.fn(),
    )
    return null
  }
  renderToStaticMarkup(createElement(View))
  const stop = runEffects()
  await Promise.resolve()
  expect(setOffset).toHaveBeenCalledWith(-offset)
  stop()
})

const master = 'https://example.org/master.m3u8'
const film = external('样片', [{ name: '样片', url: master }], 'link')
const series = {
  ...film,
  source: { kind: 'cms' as const, name: '测试', url: 'https://example.org/api' },
  lines: [
    { name: '主线', episodes: [{ name: '第1集', url: master }] },
    { name: '备线', episodes: [{ name: '第1集', url: 'https://example.org/other.m3u8' }] },
  ],
}
const variants = (token: string) =>
  new Response(
    '#EXTM3U\n' +
      [1080, 720]
        .map(
          (height) =>
            '#EXT-X-STREAM-INF:RESOLUTION=1920x' +
            height +
            ',BANDWIDTH=2000000\n?url=' +
            encodeURIComponent('https://example.org/' + height + '.m3u8?token=' + token),
        )
        .join('\n'),
  )

function select(client: Client, { retry = false, manual = false } = {}) {
  const group = [manual ? series : film]
  const sources = group.map((item) => item.source)
  let plan!: ReturnType<typeof usePlaybackPlan>
  function View() {
    vi.mocked(useEffect).mockClear()
    const [step, setStep] = useState(manual ? -1 : 0)
    plan = usePlaybackPlan(group, undefined, sources)
    if (step === -1) {
      plan.line(0)
      setStep(0)
    } else if (!step) {
      plan.quality(720)
      setStep(1)
    } else if (retry && step === 1) {
      plan.retry()
      setStep(2)
    }
    return null
  }
  renderToStaticMarkup(createElement(RuntimeContext.Provider, { value: client }, createElement(View)))
  return plan
}

describe('直连 HLS 的签名子清单', () => {
  it.each([false, true])('等待新签名，保留画质列表且不向失效地址发请求，用户重试 %s', async (retry) => {
    vi.useFakeTimers()
    const fetcher = vi.fn().mockResolvedValueOnce(variants('old')).mockResolvedValueOnce(variants('new'))
    vi.stubGlobal('fetch', fetcher)
    const client = createClient({} as PlatformAdapter, '/api', vi.fn())
    await client.inspectStream(master, new AbortController().signal)
    expect(select(client).url).toContain('token=old')
    if (!retry) await vi.advanceTimersByTimeAsync(21000)
    const waiting = select(client, { retry })
    expect(waiting.url).toBeUndefined()
    expect(waiting.error).toBe('')
    expect(waiting.heights).toEqual([1080, 720])
    const stop = runEffects()
    await vi.advanceTimersByTimeAsync(0)
    expect(select(client).url).toContain('720.m3u8?token=new')
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([client.media(master), client.media(master)])
    stop()
    client.dispose()
  })

  it('离开手选线路后取消刷新，迟到的清单不能覆盖新的签名', async () => {
    vi.useFakeTimers()
    let finish!: (response: Response) => void
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(variants('old'))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve
          }),
      )
      .mockResolvedValueOnce(variants('new'))
    vi.stubGlobal('fetch', fetcher)
    const client = createClient({} as PlatformAdapter, '/api', vi.fn())
    const signal = new AbortController().signal
    await client.inspectStream(master, signal)
    await vi.advanceTimersByTimeAsync(21000)
    const pending = select(client, { manual: true })
    expect(pending.choice.manual).toBe(0)
    expect(pending.url).toBeUndefined()
    const stop = runEffects()
    stop()
    expect(fetcher.mock.calls[1][1].signal.aborted).toBe(true)
    await client.inspectStream(master, signal)
    finish(variants('late'))
    await vi.advanceTimersByTimeAsync(0)
    expect(select(client, { manual: true }).url).toContain('token=new')
    expect(vi.getTimerCount()).toBe(0)
    client.dispose()
  })
})
