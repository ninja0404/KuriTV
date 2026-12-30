import {
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent,
  type RefObject,
} from 'react'
import { Volume2, VolumeX } from 'lucide-react'
import { clock, timelinePosition } from '@kuritv/core'
import { mergeSpans, type MediaSpan } from '@kuritv/player-web'
import { Icon } from '../components'

const thumbSize = 12
const dragThreshold = 4
const fill = (value: number) => ({ '--fill': Math.max(0, Math.min(100, value * 100)) + '%' }) as CSSProperties
const marks = (value: number) =>
  ({
    ...fill(value),
    '--thumb-size': thumbSize + 'px',
  }) as CSSProperties

export function useScrub(
  video: RefObject<HTMLVideoElement | null>,
  step: (target: number) => void,
  play: (v: HTMLVideoElement) => void,
) {
  const [drag, setDrag] = useState<number>()
  const active = useRef<{
    pointer: number
    startX: number
    target: number
    resume: boolean
    dragging: boolean
  } | null>(null)

  function reset() {
    active.current = null
    setDrag(undefined)
  }
  function toggleResume() {
    const pointer = active.current
    if (!pointer) return
    pointer.resume = !pointer.resume
    return pointer.resume
  }
  function begin(pointer: number, startX: number, target: number) {
    const v = video.current
    if (!v || active.current) return
    active.current = { pointer, startX, target, resume: !v.paused, dragging: false }
  }
  function move(pointer: number, x: number, target: number) {
    const gesture = active.current
    if (!gesture || gesture.pointer !== pointer) return
    if (!gesture.dragging) {
      if (Math.abs(x - gesture.startX) < dragThreshold) return
      gesture.dragging = true
      video.current?.pause()
    }
    setDrag(target)
  }
  function end(pointer: number, target?: number) {
    const gesture = active.current
    if (!gesture || gesture.pointer !== pointer) return
    reset()
    const v = video.current
    if (!v || v.error) return
    if (target !== undefined) step(gesture.dragging ? target : gesture.target)
    if (gesture.resume && v.paused) play(v)
    else if (!gesture.resume && !v.paused) v.pause()
  }
  function cancel() {
    if (active.current) end(active.current.pointer)
  }
  const onBlur = useEffectEvent(cancel)
  useEffect(() => {
    window.addEventListener('blur', onBlur)
    return () => window.removeEventListener('blur', onBlur)
  }, [])
  function change(target: number) {
    if (!active.current) step(target)
  }
  return { active, drag, reset, toggleResume, begin, move, end, cancel, change }
}

export function Timeline({
  time,
  duration,
  buffer,
  cached,
  scrub,
  onStart,
}: {
  time: number
  duration: number
  buffer?: TimeRanges
  cached: MediaSpan[]
  scrub: ReturnType<typeof useScrub>
  onStart: () => void
}) {
  const [hover, setHover] = useState<number>()
  const suppressHover = useRef(false)
  const preview = scrub.drag ?? hover
  function position(e: PointerEvent<HTMLInputElement>) {
    const rect = e.currentTarget.getBoundingClientRect()
    return timelinePosition(e.clientX - rect.left, rect.width, thumbSize, duration)
  }
  const shownTime = scrub.drag ?? time
  const mergedSpans = useMemo(() => {
    const spans = [...cached]
    if (buffer) {
      for (let i = 0; i < buffer.length; i++) spans.push([buffer.start(i), buffer.end(i)])
    }
    return mergeSpans(spans)
  }, [cached, buffer])
  return (
    <div className="timeline relative mb-1.5 flex h-[30px] items-center" style={marks(shownTime / duration)}>
      {preview !== undefined && (
        <span
          aria-hidden
          className="seek-preview pointer-events-none absolute bottom-[calc(100%+6px)] -translate-x-1/2 rounded-choice border border-line bg-surface/95 px-[9px] py-[5px] text-[13px] tabular-nums text-white shadow-[0_3px_10px_#0005]"
          style={{ left: `clamp(84px, ${(preview / duration) * 100}%, 100% - 84px)` }}
        >
          {clock(preview)}
          {scrub.drag !== undefined && (
            <span className="ml-2 text-selected-text">
              {shownTime >= time ? '+' : '−'}
              {clock(Math.abs(shownTime - time))}
            </span>
          )}
        </span>
      )}
      <div aria-hidden className="timeline-track pointer-events-none absolute overflow-hidden rounded-full">
        {mergedSpans.map(([from, to]) => {
          const start = Math.max(0, from)
          const end = Math.min(duration, to)
          return end > start ? (
            <i
              key={start}
              className="timeline-cache absolute inset-y-0"
              style={{
                ...fill((shownTime - start) / (end - start)),
                left: (start / duration) * 100 + '%',
                width: ((end - start) / duration) * 100 + '%',
              }}
            />
          ) : null
        })}
      </div>
      <input
        type="range"
        aria-label="播放进度"
        min="0"
        max={duration}
        value={Math.min(shownTime, duration)}
        aria-valuetext={clock(shownTime)}
        step="0.05"
        onKeyDown={(event) => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const target = shownTime + (event.key === 'ArrowLeft' ? -10 : 10)
          scrub.change(Math.max(0, Math.min(duration, target)))
        }}
        className="touch-none"
        onPointerEnter={() => {
          if (!scrub.active.current) suppressHover.current = false
        }}
        onPointerLeave={() => setHover(undefined)}
        onPointerDown={(e) => {
          if (!e.isPrimary || e.button !== 0 || scrub.active.current) return
          e.preventDefault()
          onStart()
          suppressHover.current = true
          setHover(undefined)
          e.currentTarget.setPointerCapture(e.pointerId)
          scrub.begin(e.pointerId, e.clientX, position(e))
        }}
        onPointerMove={(e) => {
          if (scrub.active.current) {
            if (e.buttons & 1) scrub.move(e.pointerId, e.clientX, position(e))
            else scrub.end(e.pointerId)
          } else if (!suppressHover.current && e.pointerType !== 'touch' && !e.buttons) {
            setHover(position(e))
          }
        }}
        onPointerUp={(e) => {
          scrub.end(e.pointerId, position(e))
          e.currentTarget.blur()
        }}
        onPointerCancel={(e) => scrub.end(e.pointerId)}
        onLostPointerCapture={(e) => scrub.end(e.pointerId)}
        onChange={(e) => {
          if (e.nativeEvent.type === 'input') scrub.change(+e.target.value)
        }}
      />
    </div>
  )
}

export function VolumeControl({
  vol,
  setVol,
  mute,
}: {
  vol: number
  setVol: (level: number) => void
  mute: () => void
}) {
  return (
    <>
      <Icon icon={vol ? Volume2 : VolumeX} label={vol ? '静音' : '取消静音'} shortcut="M" onClick={mute} />
      <div
        className="volume-control relative mr-1.5 flex h-9 flex-none items-center max-[970px]:mr-px"
        data-tip={'音量 ' + Math.round(vol * 100) + '%'}
      >
        <input
          type="range"
          aria-label="音量"
          aria-valuetext={Math.round(vol * 100) + '%'}
          min="0"
          max="1"
          value={vol}
          step=".01"
          style={marks(vol)}
          onPointerUp={(e) => e.currentTarget.blur()}
          onChange={(e) => setVol(+e.target.value)}
        />
      </div>
    </>
  )
}
