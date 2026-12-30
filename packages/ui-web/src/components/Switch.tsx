import { useEffect, useRef, useState } from 'react'
import * as SwitchPrimitive from '@radix-ui/react-switch'
import { useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { cn } from '../lib/cn'
import { appleSpring, instantTransition, rubberband } from '../lib/motion'

const TRACK_INNER = 42
const THUMB_SIZE = 22
const THUMB_STRETCH = 27
const THUMB_DRAG_WIDTH = 25
const TRAVEL = TRACK_INNER - THUMB_SIZE
const DRAG_THRESHOLD = 4

const TRACK_BASE_CLASS =
  'switch relative inline-flex h-[26px] w-[46px] shrink-0 cursor-pointer items-center justify-start rounded-full p-[2px] touch-none ring-1 ring-inset ring-white/[0.08] shadow-[inset_0_1px_2.5px_#00000059] transition-[background-color,box-shadow] duration-220 ease-out active:!scale-100'

const TRACK_ON_CLASS =
  'bg-accent shadow-[inset_0_1px_2px_#00000026,0_0_0_0.5px_color-mix(in_srgb,var(--accent)_40%,transparent)]'

const TRACK_MIXED_CLASS =
  'bg-[color-mix(in_srgb,var(--accent)_45%,#3e4049)] shadow-[inset_0_1px_2px_#00000033,0_0_0_0.5px_color-mix(in_srgb,var(--accent)_32%,transparent)]'

const TRACK_OFF_CLASS = 'bg-[#3e4049]'

const THUMB_BASE_CLASS =
  'pointer-events-none block h-[22px] shrink-0 rounded-full bg-white shadow-[0_2px_6px_#00000052,0_0.5px_1.5px_#00000038,inset_0_0.5px_0_#ffffffd9] will-change-transform'

export type TriState = 'false' | 'mixed' | 'true'

export function TriStateSwitch({
  label,
  state,
  tip,
  disabled,
  className,
  onChange,
}: {
  label: string
  state: TriState
  tip?: string
  disabled?: boolean
  className?: string
  onChange: () => void
}) {
  const reducedMotion = useReducedMotion()
  const [pressed, setPressed] = useState(false)
  const width = pressed && !disabled ? THUMB_STRETCH : THUMB_SIZE
  const x =
    state === 'true' ? TRACK_INNER - width : state === 'mixed' ? (TRACK_INNER - width) / 2 : 0
  const trackClass =
    state === 'true' ? TRACK_ON_CLASS : state === 'mixed' ? TRACK_MIXED_CLASS : TRACK_OFF_CLASS

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state}
      aria-label={label}
      data-tip={tip}
      disabled={disabled}
      onClick={(e) => {
        if (e.detail > 0) e.currentTarget.blur()
        onChange()
      }}
      onPointerDown={(e) => {
        if (disabled || (e.button !== 0 && e.pointerType === 'mouse')) return
        setPressed(true)
      }}
      onPointerUp={() => setPressed(false)}
      onPointerLeave={() => setPressed(false)}
      onPointerCancel={() => setPressed(false)}
      className={cn(TRACK_BASE_CLASS, trackClass, className)}
    >
      <motion.span
        aria-hidden
        className={THUMB_BASE_CLASS}
        initial={false}
        animate={{ x, width }}
        transition={
          reducedMotion
            ? instantTransition
            : {
                x: appleSpring.switchThumb,
                width: appleSpring.switchSquish,
              }
        }
      />
    </button>
  )
}

export function Switch({
  name,
  checked,
  onChange,
}: {
  name: string
  checked: boolean
  onChange: () => void
}) {
  const reducedMotion = useReducedMotion()
  const [pressed, setPressed] = useState(false)
  const [dragX, setDragX] = useState<number | null>(null)
  const [dragStretch, setDragStretch] = useState(0)
  const gestureRef = useRef<{
    pointerId: number
    startX: number
    baseX: number
    dragging: boolean
    lastX: number
    lastT: number
    velocity: number
  } | null>(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<number>(0)

  useEffect(() => () => clearTimeout(suppressTimerRef.current), [])

  const isDragging = dragX !== null
  const previewChecked = isDragging ? dragX >= TRAVEL / 2 : checked

  const restingWidth = pressed ? THUMB_STRETCH : THUMB_SIZE
  const width = isDragging ? THUMB_DRAG_WIDTH + dragStretch : restingWidth
  const x = isDragging
    ? Math.max(0, Math.min(TRACK_INNER - width, dragX))
    : checked
      ? TRACK_INNER - width
      : 0

  function finishGesture(commitTarget: boolean, targetChecked?: boolean) {
    const gesture = gestureRef.current
    gestureRef.current = null
    setPressed(false)
    setDragX(null)
    setDragStretch(0)
    if (gesture?.dragging) {
      suppressClickRef.current = true
      clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false
      }, 120)
      if (commitTarget && targetChecked !== undefined && targetChecked !== checked) {
        onChange()
      }
    }
  }

  return (
    <SwitchPrimitive.Root
      type="button"
      aria-label={name}
      checked={checked}
      onCheckedChange={() => {
        if (suppressClickRef.current) {
          suppressClickRef.current = false
          return
        }
        onChange()
      }}
      onPointerDown={(e) => {
        if (e.button !== 0 && e.pointerType === 'mouse') return
        e.currentTarget.setPointerCapture?.(e.pointerId)
        setPressed(true)
        gestureRef.current = {
          pointerId: e.pointerId,
          startX: e.clientX,
          baseX: checked ? TRAVEL : 0,
          dragging: false,
          lastX: e.clientX,
          lastT: performance.now(),
          velocity: 0,
        }
      }}
      onPointerMove={(e) => {
        const g = gestureRef.current
        if (!g || g.pointerId !== e.pointerId) return
        const dx = e.clientX - g.startX
        const now = performance.now()
        const dt = Math.max(1, now - g.lastT)
        g.velocity = ((e.clientX - g.lastX) / dt) * 1000
        g.lastX = e.clientX
        g.lastT = now
        if (!g.dragging && Math.abs(dx) >= DRAG_THRESHOLD) {
          g.dragging = true
        }
        if (!g.dragging) return
        const raw = g.baseX + dx
        const maxDragX = TRACK_INNER - THUMB_DRAG_WIDTH
        if (raw < 0) {
          setDragX(0)
          setDragStretch(Math.min(4, Math.abs(rubberband(raw, 14, 0.55))))
        } else if (raw > maxDragX) {
          setDragX(maxDragX)
          setDragStretch(Math.min(4, Math.abs(rubberband(raw - maxDragX, 14, 0.55))))
        } else {
          setDragX(raw)
          setDragStretch(0)
        }
      }}
      onPointerUp={(e) => {
        const g = gestureRef.current
        if (!g || g.pointerId !== e.pointerId) return
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
        if (g.dragging) {
          const raw = g.baseX + (e.clientX - g.startX)
          const projected = raw + (g.velocity / 1000) * 60
          finishGesture(true, projected >= TRAVEL / 2)
        } else {
          finishGesture(false)
        }
      }}
      onPointerCancel={() => finishGesture(false)}
      onLostPointerCapture={() => {
        if (gestureRef.current) finishGesture(false)
      }}
      className={cn(TRACK_BASE_CLASS, previewChecked ? TRACK_ON_CLASS : TRACK_OFF_CLASS)}
    >
      <SwitchPrimitive.Thumb asChild>
        <motion.span
          className={THUMB_BASE_CLASS}
          initial={false}
          animate={{ x, width }}
          transition={
            reducedMotion || isDragging
              ? instantTransition
              : {
                  x: appleSpring.switchThumb,
                  width: appleSpring.switchSquish,
                }
          }
        />
      </SwitchPrimitive.Thumb>
    </SwitchPrimitive.Root>
  )
}
