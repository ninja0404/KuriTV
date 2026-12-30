import type { LevelDetails, MediaFragment } from 'hls.js'
import { afterEach, expect, it, vi } from 'vitest'
import { createSeekPreload, fragmentKey } from '../packages/player-web/src/seekPreload'

function setup() {
  const fragments = Array.from({ length: 1200 }, (_, sn) => ({
    sn,
    type: 'main',
    level: 0,
    cc: 0,
    start: sn * 6,
    end: sn * 6 + 6,
    url: '/media/' + sn,
  })) as MediaFragment[]
  const details = { fragments, live: false } as LevelDetails
  const video = Object.assign(new EventTarget(), {
    currentTime: 1800,
    duration: 7200,
    readyState: 4,
    playbackRate: 1,
    buffered: { length: 1, start: () => 1800, end: () => 1808 },
  })
  const life = new AbortController()
  const cached = new Set<string>()
  const save = vi.fn((key: string) => cached.add(key))
  const preload = createSeekPreload(
    video as unknown as HTMLVideoElement,
    life.signal,
    (key) => cached.has(key),
    save,
  )
  const seek = (time: number) => preload.noteSeek(time, details)
  return { video, life, fragments, details, cached, save, preload, seek }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('两小时点播连跳后优先保留当前缓冲，并发补齐两个旧落点，分片不重下', async () => {
  const { video, life, fragments, cached, preload, seek } = setup()
  const fetcher = vi.fn(async (_url: string, _options: RequestInit) => {
    return new Response('data')
  })
  vi.stubGlobal('fetch', fetcher)
  cached.add(fragmentKey(fragments[101]))
  video.playbackRate = 2
  seek(600)
  seek(3600)
  seek(1800)
  expect(fetcher).not.toHaveBeenCalled()
  video.playbackRate = 1
  video.dispatchEvent(new Event('progress'))
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual(['/media/600', '/media/100'])
  expect(fetcher.mock.calls.every(([, options]) => options.priority === 'low')).toBe(true)
  await vi.waitFor(() => expect(cached.size).toBe(6))
  expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([
    '/media/100',
    '/media/102',
    '/media/600',
    '/media/601',
    '/media/602',
  ])
  expect(preload.pending(fragmentKey(fragments[100]))).toBeUndefined()
  life.abort()
})

it('换画质与退出中止后台请求，迟到响应不能写入，直播和缓存失效时不发起请求', async () => {
  const { life, details, fragments, save, preload, seek } = setup()
  const signals: AbortSignal[] = []
  vi.stubGlobal('fetch', async (_url: string, options: RequestInit) => {
    signals.push(options.signal!)
    return new Response('data')
  })
  details.live = true
  seek(600)
  seek(3600)
  details.live = false
  seek(600)
  expect(signals).toHaveLength(0)
  seek(1800)
  const cancelled = preload.pending(fragmentKey(fragments[100]))
  preload.reset()
  expect(signals[0].aborted).toBe(true)
  seek(3600)
  seek(1800)
  const disposed = preload.pending(fragmentKey(fragments[600]))
  life.abort()
  expect(signals[1].aborted).toBe(true)
  await Promise.all([cancelled, disposed])
  expect(save).not.toHaveBeenCalled()
  const next = setup()
  next.preload.disable()
  next.seek(600)
  next.seek(1800)
  expect(signals).toHaveLength(2)
})

it('损坏的字节范围响应不写缓存，也不继续预取后续分片', async () => {
  const { fragments, save, preload, seek } = setup()
  const frag = fragments[100]
  Object.assign(frag, { byteRangeStartOffset: 20, byteRangeEndOffset: 24 })
  const fetcher = vi.fn(
    async () => new Response('data', { status: 206, headers: { 'Content-Range': 'bytes 0-3/100' } }),
  )
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.stubGlobal('fetch', fetcher)
  seek(600)
  seek(1800)
  await preload.pending(fragmentKey(frag, 20, 24))
  preload.pump()
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(save).not.toHaveBeenCalled()
})
