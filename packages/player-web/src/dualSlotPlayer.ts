import { attachPlayback, type PlaybackSession } from './session'
import type { MediaSpan } from './fragmentCache'

export type SlotId = 0 | 1
export type PlaybackSource = Parameters<typeof attachPlayback>[1]
export type PlaybackEventHandlers = Parameters<typeof attachPlayback>[2]

export type TrackSnapshot = {
  levels: string[]
  activeLevel: number
  audios: string[]
  audio: number
}

export type MountedSlot = {
  slot: SlotId
  gen: number
}

export function createSessionEventDelegate(initial: PlaybackEventHandlers) {
  let active: PlaybackEventHandlers | null = initial
  let cached: MediaSpan[] = []
  const events: PlaybackEventHandlers = {
    shouldPlay: () => active?.shouldPlay() ?? false,
    onBusy: (busy) => active?.onBusy(busy),
    onCached: (ranges) => {
      cached = ranges
      active?.onCached?.(ranges)
    },
    onCacheUnavailable: () => active?.onCacheUnavailable?.(),
    onError: (message, position) => active?.onError(message, position),
    onRetry: (reason) => active?.onRetry(reason),
    onLevels: (levels) => active?.onLevels(levels),
    onLevelSwitched: (level, label) => active?.onLevelSwitched?.(level, label),
    onAudioTracks: (names) => active?.onAudioTracks(names),
    onAudioTrack: (index) => active?.onAudioTrack(index),
  }
  return {
    events,
    promote(next: PlaybackEventHandlers) {
      active = next
      active.onCached?.(cached)
    },
    silence() {
      active = null
    },
  }
}

function waitForMediaEvent(
  video: HTMLVideoElement,
  events: readonly string[],
  predicate: () => boolean,
  signal: AbortSignal,
  timeoutMs: number,
  onError: Promise<never>,
) {
  if (predicate()) return Promise.resolve()
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<void>((resolve, reject) => {
    const local = new AbortController()
    const cleanup = () => {
      clearTimeout(timer)
      local.abort()
    }
    const done = () => {
      cleanup()
      resolve()
    }
    const fail = (err: unknown) => {
      cleanup()
      reject(err)
    }
    const check = () => {
      if (signal.aborted) return fail(new DOMException('Aborted', 'AbortError'))
      if (video.error) return fail(new Error('目标流解码失败'))
      if (predicate()) done()
    }
    const timer = setTimeout(() => fail(new Error('预热超时')), Math.max(1, timeoutMs))
    signal.addEventListener('abort', () => fail(new DOMException('Aborted', 'AbortError')), {
      once: true,
      signal: local.signal,
    })
    video.addEventListener('error', () => fail(new Error('目标流加载失败')), {
      once: true,
      signal: local.signal,
    })
    for (const name of events) video.addEventListener(name, check, { signal: local.signal })
    void onError.catch(fail)
    check()
  })
}

function raceWithGuards<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  timeoutMs: number,
  sessionError: Promise<never>,
): Promise<T> {
  if (signal.aborted) return Promise.reject(new DOMException('Aborted', 'AbortError'))
  return new Promise<T>((resolve, reject) => {
    const local = new AbortController()
    const finish = (fn: () => void) => {
      clearTimeout(timer)
      local.abort()
      fn()
    }
    const timer = setTimeout(() => finish(() => reject(new Error('预热超时'))), Math.max(1, timeoutMs))
    signal.addEventListener('abort', () => finish(() => reject(new DOMException('Aborted', 'AbortError'))), {
      once: true,
      signal: local.signal,
    })
    void sessionError.catch((err) => finish(() => reject(err)))
    promise.then(
      (value) => finish(() => resolve(value)),
      (err) => finish(() => reject(err)),
    )
  })
}

export async function waitForStandbyReady(
  standby: HTMLVideoElement,
  options: {
    live: boolean
    getActiveState: () => { paused: boolean; currentTime: number }
    signal: AbortSignal
    timeoutMs: number
    sessionError: Promise<never>
  },
) {
  const { live, getActiveState, signal, timeoutMs, sessionError } = options
  const deadline = Date.now() + timeoutMs
  const remaining = () => Math.max(0, deadline - Date.now())

  let sawCanPlay = false
  const markCanPlay = () => {
    sawCanPlay = true
  }
  standby.addEventListener('canplay', markCanPlay, { signal })
  standby.addEventListener('canplaythrough', markCanPlay, { signal })
  standby.addEventListener('playing', markCanPlay, { signal })

  try {
    await waitForMediaEvent(
      standby,
      ['canplay', 'canplaythrough', 'playing', 'loadeddata', 'seeked'],
      () => {
        if (standby.error) return false
        const bufferedReady = standby.readyState >= 3 || sawCanPlay
        return bufferedReady && !standby.seeking
      },
      signal,
      remaining(),
      sessionError,
    )
    if (signal.aborted) throw new DOMException('Aborted', 'AbortError')

    const activeState = getActiveState()
    const hasDuration = Number.isFinite(standby.duration) && standby.duration > 0

    if (!activeState.paused) {
      if (!live && hasDuration) {
        const currentNow = getActiveState().currentTime
        const drift = standby.currentTime - currentNow
        if (Math.abs(drift) > 0.4) {
          const catchUp = Math.min(Math.max(0, standby.duration - 0.1), Math.max(0, currentNow + 0.15))
          standby.currentTime = catchUp
          await waitForMediaEvent(
            standby,
            ['seeked', 'canplay', 'playing'],
            () => !standby.seeking && standby.readyState >= 2,
            signal,
            remaining(),
            sessionError,
          )
        }
      }
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')

      const latestState = getActiveState()
      if (!latestState.paused) {
        if (standby.paused) {
          await raceWithGuards(Promise.resolve(standby.play()), signal, remaining(), sessionError)
        }
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
        if (!standby.paused && !standby.error) {
          const startAt = standby.currentTime
          let progressed = false
          await new Promise<void>((resolve) => {
            const local = new AbortController()
            const finish = () => {
              clearTimeout(guard)
              local.abort()
              resolve()
            }
            const onAdvance = () => {
              if (standby.currentTime > startAt || standby.readyState >= 3) {
                progressed = true
                finish()
              }
            }
            const guard = setTimeout(finish, Math.min(240, remaining()))
            signal.addEventListener('abort', finish, { once: true, signal: local.signal })
            standby.addEventListener('timeupdate', onAdvance, { signal: local.signal })
            standby.addEventListener('playing', onAdvance, { signal: local.signal })
            standby.addEventListener('error', finish, { once: true, signal: local.signal })
          })
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
          if (standby.error || (standby.paused && !getActiveState().paused && !progressed)) {
            throw new Error('目标流未能进入播放状态')
          }
        }
      } else {
        standby.pause()
      }
    }

    const finalState = getActiveState()
    if (finalState.paused) {
      standby.pause()
      if (!live && hasDuration) {
        const clamped = Math.min(standby.duration, Math.max(0, finalState.currentTime))
        if (Math.abs(standby.currentTime - clamped) > 0.08 || standby.seeking) {
          standby.currentTime = clamped
          await waitForMediaEvent(
            standby,
            ['seeked', 'canplay', 'loadeddata'],
            () => !standby.seeking && standby.readyState >= 2,
            signal,
            remaining(),
            sessionError,
          )
        }
      }
    }
  } finally {
    standby.removeEventListener('canplay', markCanPlay)
    standby.removeEventListener('canplaythrough', markCanPlay)
    standby.removeEventListener('playing', markCanPlay)
  }
}

type SlotSession = {
  source: PlaybackSource
  session: PlaybackSession
  delegate: ReturnType<typeof createSessionEventDelegate>
}

type SlotState = {
  active: MountedSlot
  warming: MountedSlot | null
  retiring: MountedSlot | null
}

type PlayerOptions = {
  events: (slot: SlotId) => PlaybackEventHandlers
  settings: () => { speed: number; volume: number; loop: boolean; paused: boolean }
  onChange: (state: SlotState) => void
}

function release(slot?: SlotSession) {
  slot?.delegate.silence()
  slot?.session.dispose()
}

export class DualSlotPlayer {
  private current?: SlotSession
  private retiring?: SlotSession
  private retirementTimer?: ReturnType<typeof setTimeout>
  private pending?: { controller: AbortController; standby?: SlotSession }
  private videos: (HTMLVideoElement | null)[] = [null, null]
  private mount?: (video: HTMLVideoElement) => void
  private generation = 0
  private attempt = 0
  private state: SlotState = { active: { slot: 0, gen: 0 }, warming: null, retiring: null }

  constructor(private readonly options: PlayerOptions) {}

  get slots() {
    return this.state
  }
  get session() {
    return this.current?.session ?? null
  }
  get video() {
    return this.videos[this.state.active.slot]
  }

  private update(next: Partial<SlotState>) {
    this.state = { ...this.state, ...next }
    this.options.onChange(this.state)
  }

  bind(slot: SlotId, video: HTMLVideoElement | null) {
    this.videos[slot] = video
    if (video && this.state.warming?.slot === slot) this.mount?.(video)
  }

  cancel() {
    const task = this.pending
    if (!task) return
    this.pending = undefined
    this.mount = undefined
    task.controller.abort()
    release(task.standby)
    this.update({ warming: null })
  }

  private finishRetiring() {
    clearTimeout(this.retirementTimer)
    if (!this.state.retiring) return
    release(this.retiring)
    this.retiring = undefined
    this.update({ retiring: null })
  }

  reset() {
    this.cancel()
    this.finishRetiring()
  }

  dispose() {
    this.reset()
    release(this.current)
    this.current = undefined
  }

  synchronize(source: PlaybackSource | undefined, attempt: number, beforeStart: () => void) {
    const previous = this.current?.source
    if (
      previous &&
      source &&
      attempt === this.attempt &&
      previous.address === source.address &&
      previous.sourceUrl === source.sourceUrl &&
      previous.hls === source.hls &&
      previous.segmented === source.segmented &&
      previous.live === source.live &&
      previous.compatibility === source.compatibility &&
      previous.local === source.local
    )
      return

    this.dispose()
    this.attempt = attempt
    beforeStart()
    const video = this.video
    if (!video || !source) return
    const delegate = createSessionEventDelegate(this.options.events(this.state.active.slot))
    this.current = { source, delegate, session: attachPlayback(video, source, delegate.events) }
  }

  async swap<T>(options: {
    resolve: (signal: AbortSignal) => Promise<{ choice: T; source?: PlaybackSource }>
    commit: (
      choice: T,
      promotion?: { slot: SlotId; video: HTMLVideoElement; tracks: TrackSnapshot; segmented: boolean },
    ) => void
    retirementMs: () => number
    timeoutMs?: number
  }) {
    this.reset()
    const task: NonNullable<typeof this.pending> = { controller: new AbortController() }
    this.pending = task
    const { signal } = task.controller
    const previous = this.state.active
    const slot = previous.slot === 0 ? 1 : 0
    try {
      const { choice, source } = await options.resolve(signal)
      if (signal.aborted) return
      if (!source) {
        this.pending = undefined
        options.commit(choice)
        return
      }
      const active = this.video
      if (!active || active.error || !this.current) throw Error('当前视频未就绪')
      const warming: MountedSlot = { slot, gen: ++this.generation }
      const video = await new Promise<HTMLVideoElement>((resolve, reject) => {
        const abort = () => reject(new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', abort, { once: true })
        this.mount = (element) => {
          this.mount = undefined
          signal.removeEventListener('abort', abort)
          resolve(element)
        }
        this.update({ warming })
      })
      if (signal.aborted) return
      const settings = this.options.settings()
      video.muted = true
      video.volume = 0
      video.defaultPlaybackRate = video.playbackRate = settings.speed
      video.loop = settings.loop
      const time = source.live ? 0 : active.currentTime + (active.paused ? 0 : 0.6)
      const position =
        Number.isFinite(active.duration) && active.duration > 1
          ? Math.min(active.duration - 0.5, Math.max(0, time))
          : Math.max(0, time)
      const tracks: TrackSnapshot = { levels: [], activeLevel: -1, audios: [], audio: 0 }
      let rejectWarmup!: (error: Error) => void
      const sessionError = new Promise<never>((_, reject) => {
        rejectWarmup = reject
      })
      sessionError.catch(() => {})
      const paused = () => active.paused || this.options.settings().paused
      const delegate = createSessionEventDelegate({
        shouldPlay: () => !paused(),
        onBusy: () => {},
        onRetry: () => {},
        onLevels: (levels) => {
          tracks.levels = levels
        },
        onLevelSwitched: (level) => {
          tracks.activeLevel = level
        },
        onAudioTracks: (names) => {
          tracks.audios = names
        },
        onAudioTrack: (index) => {
          tracks.audio = index
        },
        onError: (message) => rejectWarmup(Error(message || '目标流播放失败')),
      })
      const session = attachPlayback(video, { ...source, position }, delegate.events)
      task.standby = { session, delegate, source }
      await waitForStandbyReady(video, {
        live: source.live,
        getActiveState: () => ({ paused: paused(), currentTime: active.currentTime }),
        signal,
        timeoutMs: options.timeoutMs ?? 12_000,
        sessionError,
      })
      if (signal.aborted) return
      if (session.failed || video.error || active.error || active !== this.video)
        throw Error('目标流未能就绪')

      const latest = this.options.settings()
      video.defaultPlaybackRate = video.playbackRate = latest.speed
      video.loop = latest.loop
      video.volume = latest.volume
      this.retiring = this.current
      this.retiring.delegate.silence()
      active.muted = true
      active.volume = 0
      video.muted = latest.volume === 0
      this.current = task.standby
      this.pending = undefined
      this.update({ active: warming, warming: null, retiring: previous })
      delegate.promote(this.options.events(slot))
      this.retirementTimer = setTimeout(() => this.finishRetiring(), options.retirementMs())
      options.commit(choice, { slot, video, tracks, segmented: source.segmented })
    } catch (error) {
      if (signal.aborted) return
      this.cancel()
      throw error
    }
  }
}
