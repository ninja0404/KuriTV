import { useEffect, useRef, useState, type RefObject } from 'react'
import {
  DualSlotPlayer,
  type PlaybackSource,
  type PlaybackSession,
  type PlaybackEventHandlers,
  type SlotId,
  type TrackSnapshot,
} from '@kuritv/player-web'
import { isPlaylist } from '@kuritv/core'
import { prefersReducedMotion } from '../lib/motion'
import type { ResolvedStreamChoice } from './usePlaybackPlan'
import {
  REDUCED_CLEANUP_MS,
  WAVE_CLEANUP_MS,
  type SwapNotice,
  type SwapPreparingTarget,
  type WaveRevealState,
} from './WaveTransition'

const SUCCESS_PILL_MS = 1_800
const FAILED_PILL_MS = 3_200

export type SwapRequest = {
  kind: 'lines' | 'quality'
  value: number | undefined
  label: string
  fallbackUnit: '画质' | '片源'
  target?: SwapPreparingTarget
  formatSuccess?: (resolved: ResolvedStreamChoice) => string
}

type UseSeamlessSwapOptions = {
  live: boolean
  currentUrl?: string
  media: (url: string) => string
  computeSegmented: (url: string, isHls: boolean, speed: number) => boolean
  resolveChoice: (
    kind: 'lines' | 'quality',
    value: number | undefined,
    signal: AbortSignal,
  ) => Promise<ResolvedStreamChoice | null>
  commitChoice: (resolved: ResolvedStreamChoice) => void
  videoRef: RefObject<HTMLVideoElement | null>
  sessionRef: RefObject<PlaybackSession | null>
  keepPausedRef: RefObject<boolean>
  speedRef: RefObject<number>
  volRef: RefObject<number>
  repeatRef: RefObject<boolean>
  buildActiveEvents: (slot: SlotId) => PlaybackEventHandlers
  onPromoted: (payload: {
    slot: SlotId
    video: HTMLVideoElement
    resolved: ResolvedStreamChoice
    segmented: boolean
    tracks: TrackSnapshot
  }) => void
  timeoutMs?: number
}

export function useSeamlessSwap(options: UseSeamlessSwapOptions) {
  const optsRef = useRef(options)
  optsRef.current = options

  const [player] = useState(
    () =>
      new DualSlotPlayer({
        events: (slot) => optsRef.current.buildActiveEvents(slot),
        settings: () => ({
          speed: optsRef.current.speedRef.current,
          volume: optsRef.current.volRef.current,
          loop: optsRef.current.repeatRef.current,
          paused: optsRef.current.keepPausedRef.current,
        }),
        onChange: (state) => {
          optsRef.current.videoRef.current = player.video
          optsRef.current.sessionRef.current = player.session
          setSlots(state)
        },
      }),
  )
  const [slots, setSlots] = useState(player.slots)
  const [slotRefCallbacks] = useState(() => {
    const bind = (slot: SlotId) => (video: HTMLVideoElement | null) => {
      player.bind(slot, video)
      if (slot === player.slots.active.slot) optsRef.current.videoRef.current = video
    }
    return [bind(0), bind(1)]
  })
  const [notice, setNotice] = useState<SwapNotice | null>(null)
  const [reveal, setReveal] = useState<WaveRevealState | null>(null)

  const noticeTimerRef = useRef<number>(0)
  const revealTimerRef = useRef<number>(0)
  const serialRef = useRef(0)

  function clearNoticeTimer() {
    window.clearTimeout(noticeTimerRef.current)
    noticeTimerRef.current = 0
  }

  function showNotice(next: SwapNotice | null, autoHideMs?: number) {
    clearNoticeTimer()
    setNotice(next)
    if (next && autoHideMs) {
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice((current) => (current === next ? null : current))
      }, autoHideMs)
    }
  }

  function clearRevealNow() {
    window.clearTimeout(revealTimerRef.current)
    revealTimerRef.current = 0
    setReveal(null)
  }

  function triggerWave(mode: 'reveal' | 'sheen', slot: SlotId, successLabel?: string) {
    const reduced = prefersReducedMotion()
    const id = ++serialRef.current
    window.clearTimeout(revealTimerRef.current)
    setReveal({ id, mode, slot, reduced })
    const duration = reduced ? REDUCED_CLEANUP_MS : WAVE_CLEANUP_MS
    revealTimerRef.current = window.setTimeout(() => {
      setReveal((current) => (current?.id === id ? null : current))
    }, duration)
    if (successLabel) {
      showNotice({ kind: 'succeeded', label: successLabel, id }, SUCCESS_PILL_MS)
    }
  }

  function cancelSwap(clearPreparingNotice = true) {
    player.cancel()
    if (clearPreparingNotice) setNotice((current) => (current?.kind === 'preparing' ? null : current))
  }

  function resetAll() {
    player.reset()
    clearRevealNow()
    showNotice(null)
  }

  useEffect(
    () => () => {
      player.dispose()
      optsRef.current.sessionRef.current = null
      window.clearTimeout(revealTimerRef.current)
      clearNoticeTimer()
    },
    [player],
  )

  function synchronize(source: PlaybackSource | undefined, attempt: number, beforeStart: () => void) {
    player.synchronize(source, attempt, () => {
      setNotice((current) => (current?.kind === 'preparing' ? null : current))
      beforeStart()
    })
    optsRef.current.sessionRef.current = player.session
  }

  function startSwap(request: SwapRequest) {
    showNotice({ kind: 'preparing', label: request.label, target: request.target })
    void player
      .swap<ResolvedStreamChoice>({
        resolve: async (signal) => {
          const choice = await optsRef.current.resolveChoice(request.kind, request.value, signal)
          if (!choice) throw Error('目标流暂不可用')
          const opts = optsRef.current
          if (choice.url === opts.currentUrl || signal.aborted) return { choice }
          const hls = isPlaylist(choice.url)
          return {
            choice,
            source: {
              address: opts.media(choice.url),
              sourceUrl: choice.url,
              position: 0,
              hls,
              segmented: opts.computeSegmented(choice.url, hls, opts.speedRef.current),
              compatibility: false,
              live: opts.live,
              local: choice.url.startsWith('local:') || choice.url.startsWith('blob:'),
            },
          }
        },
        timeoutMs: optsRef.current.timeoutMs,
        retirementMs: () => (prefersReducedMotion() ? REDUCED_CLEANUP_MS : WAVE_CLEANUP_MS),
        commit(resolved, promotion) {
          const opts = optsRef.current
          if (promotion) opts.onPromoted({ ...promotion, resolved })
          opts.commitChoice(resolved)
          const label = request.formatSuccess?.(resolved) ?? request.label
          if (promotion) triggerWave('reveal', promotion.slot, label)
          else showNotice({ kind: 'succeeded', label, id: ++serialRef.current }, SUCCESS_PILL_MS)
        },
      })
      .catch(() => {
        showNotice(
          {
            kind: 'failed',
            message: `${request.label} 暂不可用，已保持当前${request.fallbackUnit}继续播放`,
            id: ++serialRef.current,
          },
          FAILED_PILL_MS,
        )
      })
  }

  return {
    activeSlot: slots.active.slot,
    activeGeneration: slots.active.gen,
    currentSlot: () => player.slots.active.slot,
    warmingSlot: slots.warming,
    retiringSlot: slots.retiring,
    slotRefCallbacks,
    synchronize,
    notice,
    reveal,
    startSwap,
    cancelSwap,
    resetAll,
    triggerWave,
    showNotice,
  }
}
