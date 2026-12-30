import { useEffect, useRef, type RefObject } from 'react'
import { SpeedOptions } from '../films'

export function SpeedControl({
  trigger,
  open,
  setOpen,
  speed,
  setSpeed,
}: {
  trigger: RefObject<HTMLButtonElement | null>
  open: boolean
  setOpen: (active: boolean) => void
  speed: number
  setSpeed: (speed: number) => void
}) {
  const speedControl = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (open)
      speedControl.current
        ?.querySelector<HTMLButtonElement>('[aria-pressed=true]')
        ?.focus({ preventScroll: true })
  }, [open])

  return (
    <div
      className="speed-control min-[701px]:relative flex h-9 flex-none items-center"
      ref={speedControl}
      onBlur={(e) => {
        if (open && e.relatedTarget && !e.currentTarget.contains(e.relatedTarget as Node)) setOpen(false)
      }}
    >
      <button
        type="button"
        className="speed-trigger"
        ref={trigger}
        aria-label="倍速"
        aria-expanded={open}
        data-tip={open ? undefined : '播放倍速   [  ]'}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            setOpen(true)
          }
        }}
      >
        {speed === 1 ? '倍速' : speed + '×'}
      </button>
      {open && (
        <div className="speed-menu">
          <SpeedOptions
            value={speed}
            label="播放倍速"
            onChoose={(rate, keyboard) => {
              setSpeed(rate)
              setOpen(false)
              if (keyboard) trigger.current?.focus()
            }}
          />
        </div>
      )}
    </div>
  )
}
