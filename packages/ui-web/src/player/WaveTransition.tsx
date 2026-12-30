import { AlertCircle, Check, LoaderCircle, X } from 'lucide-react'
import { AnimatePresence, useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { cn } from '../lib/cn'
import { appleSpring, instantTransition } from '../lib/motion'

import type { SlotId } from '@kuritv/player-web'

export type SwapPreparingTarget = {
  kind: 'quality' | 'lines' | 'track'
  value?: number
}

export type SwapNotice =
  | { kind: 'preparing'; label: string; target?: SwapPreparingTarget }
  | { kind: 'succeeded'; label: string; id: number }
  | { kind: 'failed'; message: string; id: number }

export type WaveRevealState = {
  id: number
  mode: 'reveal' | 'sheen'
  slot: SlotId
  reduced: boolean
}

export const WAVE_DURATION_MS = 560
export const WAVE_CLEANUP_MS = 600
export const REDUCED_CLEANUP_MS = 240
export const WAVE_EASE = [0.22, 1, 0.36, 1] as const

const waveMaskSvg = [
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 250 100" preserveAspectRatio="none">',
  '<path d="M134 0 C140 16 123 28 128 46 C133 64 118 78 125 100 L0 100 L0 0 Z" fill="white" fill-opacity="0.24"/>',
  '<path d="M132 0 C138 16 121 28 126 46 C131 64 116 78 123 100 L0 100 L0 0 Z" fill="white" fill-opacity="0.54"/>',
  '<path d="M130 0 C136 16 119 28 124 46 C129 64 114 78 121 100 L0 100 L0 0 Z" fill="white"/>',
  '</svg>',
].join('')

export const WAVE_MASK_IMAGE = `url("data:image/svg+xml,${encodeURIComponent(waveMaskSvg)}")`

export function WaveSheen({ reveal }: { reveal: WaveRevealState | null }) {
  const prefersReduced = useReducedMotion()
  if (!reveal || reveal.reduced || prefersReduced) return null
  const sheenOpacity = reveal.mode === 'sheen' ? 0.86 : 1
  const gradientPrefix = `kuri-wave-${reveal.id}`

  return (
    <div
      className="wave-sheen-layer pointer-events-none absolute inset-0 z-[3] overflow-hidden"
      aria-hidden="true"
      data-wave-sheen={reveal.mode}
    >
      <motion.div
        key={reveal.id}
        className="absolute inset-0 will-change-transform"
        initial={{ x: '-25%', opacity: 0.9 * sheenOpacity }}
        animate={{
          x: '125%',
          opacity: [0.9 * sheenOpacity, sheenOpacity, 0.84 * sheenOpacity, 0],
        }}
        transition={{
          duration: WAVE_DURATION_MS / 1000,
          ease: WAVE_EASE,
          opacity: {
            duration: WAVE_DURATION_MS / 1000,
            times: [0, 0.24, 0.74, 1],
            ease: 'linear',
          },
        }}
      >
        <svg
          className="absolute top-0 bottom-0 -left-[12%] h-full w-[24%]"
          viewBox="0 0 60 100"
          preserveAspectRatio="none"
        >
          <defs>
            <linearGradient id={`${gradientPrefix}-glow`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#FF883E" stopOpacity="0" />
              <stop offset="32%" stopColor="#FF883E" stopOpacity="0.16" />
              <stop offset="56%" stopColor="#FFAD76" stopOpacity="0.28" />
              <stop offset="76%" stopColor="#FFF7EE" stopOpacity="0.18" />
              <stop offset="100%" stopColor="#FFF7EE" stopOpacity="0" />
            </linearGradient>
            <linearGradient id={`${gradientPrefix}-foam`} x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#FFF7EE" stopOpacity="0" />
              <stop offset="68%" stopColor="#FFF7EE" stopOpacity="0.24" />
              <stop offset="100%" stopColor="#FFFFFF" stopOpacity="0.4" />
            </linearGradient>
            <linearGradient id={`${gradientPrefix}-crest`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#FFAD76" stopOpacity="0.55" />
              <stop offset="30%" stopColor="#FFF8F0" stopOpacity="0.92" />
              <stop offset="68%" stopColor="#FFAD76" stopOpacity="0.88" />
              <stop offset="100%" stopColor="#FF883E" stopOpacity="0.5" />
            </linearGradient>
          </defs>
          <path
            d="M47 0 C53 16 36 28 41 46 C46 64 31 78 38 100 L14 100 C7 78 22 64 17 46 C12 28 29 16 23 0 Z"
            fill={`url(#${gradientPrefix}-glow)`}
          />
          <path
            d="M36 0 C42 16 25 28 30 46 C35 64 20 78 27 100 L20 100 C13 78 28 64 23 46 C18 28 35 16 29 0 Z"
            fill={`url(#${gradientPrefix}-foam)`}
          />
          <path
            d="M35 0 C41 16 24 28 29 46 C34 64 19 78 26 100"
            fill="none"
            stroke={`url(#${gradientPrefix}-crest)`}
            strokeWidth="2.1"
            vectorEffect="non-scaling-stroke"
          />
          <path
            d="M29.5 0 C35.5 16 18.5 28 23.5 46 C28.5 64 13.5 78 20.5 100"
            fill="none"
            stroke="#FFAD76"
            strokeOpacity="0.34"
            strokeWidth="1.1"
            vectorEffect="non-scaling-stroke"
          />
        </svg>
      </motion.div>
    </div>
  )
}

export function SwapPill({
  notice,
  onCancel,
}: {
  notice: SwapNotice | null
  onCancel: () => void
}) {
  const prefersReduced = useReducedMotion()
  const key = notice
    ? notice.kind === 'preparing'
      ? `preparing:${notice.label}`
      : `${notice.kind}:${notice.id}`
    : 'none'

  return (
    <div className="swap-pill-anchor pointer-events-none absolute top-[66px] right-4 left-4 z-[4] flex justify-center">
      <AnimatePresence mode="wait">
        {notice && (
          <motion.div
            key={key}
            role="status"
            aria-live="polite"
            data-swap-status={notice.kind}
            className={cn(
              'swap-pill inline-flex max-w-[min(460px,calc(100vw-32px))] items-center gap-2 rounded-full border px-3.5 py-1.5 text-[13px] leading-snug font-medium tabular-nums shadow-[0_8px_28px_#0007]',
              notice.kind === 'preparing' &&
                'pointer-events-auto border-white/15 bg-[#18191fe8] text-[#f3f3f7] pr-2',
              notice.kind === 'succeeded' &&
                'pointer-events-none border-[#ffad7645] bg-[#1b1918e8] text-[#fff3e8]',
              notice.kind === 'failed' &&
                'pointer-events-none border-[#ff9e8a45] bg-[#21191ae8] text-[#ffd4cb]',
            )}
            initial={prefersReduced ? { opacity: 0 } : { opacity: 0, y: -10, scale: 0.94 }}
            animate={prefersReduced ? { opacity: 1 } : { opacity: 1, y: 0, scale: 1 }}
            exit={prefersReduced ? { opacity: 0 } : { opacity: 0, y: -6, scale: 0.96 }}
            transition={prefersReduced ? instantTransition : appleSpring.pill}
          >
            {notice.kind === 'preparing' && (
              <>
                <span className="swap-pill-dot" aria-hidden="true" />
                <LoaderCircle size={14} className="spin shrink-0 text-accent" aria-hidden="true" />
                <span className="truncate">正在准备 {notice.label}…</span>
                <button
                  type="button"
                  className="swap-pill-cancel ml-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full text-[#bdbec7] transition-colors hover:bg-white/12 hover:text-white"
                  aria-label="取消切换"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={(e) => {
                    e.stopPropagation()
                    onCancel()
                  }}
                >
                  <X size={13} />
                </button>
              </>
            )}
            {notice.kind === 'succeeded' && (
              <>
                <Check size={14} className="shrink-0 text-accent" aria-hidden="true" />
                <span className="truncate">已切换至 {notice.label}</span>
              </>
            )}
            {notice.kind === 'failed' && (
              <>
                <AlertCircle size={14} className="shrink-0 text-[#ff9e8a]" aria-hidden="true" />
                <span className="truncate">{notice.message}</span>
              </>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
