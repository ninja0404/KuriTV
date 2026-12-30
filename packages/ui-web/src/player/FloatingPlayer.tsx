import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { Pause, PictureInPicture, Play, RotateCcw, RotateCw, X } from 'lucide-react'
import { clock, readable, type PlatformAdapter } from '@kuritv/core'
import { Timeline, type useScrub } from './PlaybackSliders'
import { isMac } from '../runtime'
import styles from './floating.css?inline'

const corners = ['nw', 'ne', 'sw', 'se'] as const
type Corner = (typeof corners)[number]
type Props = {
  popup: Window
  controls: NonNullable<PlatformAdapter['floatingPlayer']>
  video: RefObject<HTMLVideoElement | null>
  activeVideoKey: string
  paused: boolean
  time: number
  duration: number
  toggle(): void
  skip(seconds: number): void
  scrub: ReturnType<typeof useScrub>
  exit(restore: boolean): void
  notify(message: string): void
}

export function FloatingPlayer({
  popup,
  controls,
  video,
  activeVideoKey,
  paused,
  time,
  duration,
  toggle,
  skip,
  scrub,
  exit,
  notify,
}: Props) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [visible, setVisible] = useState(true)
  const timer = useRef(0)
  const gesture = useRef<{ corner?: Corner; x: number; y: number; width: number }>(null)
  const hide = () => {
    if (!gesture.current && !scrub.active.current) setVisible(false)
  }
  function wake() {
    setVisible(true)
    popup.clearTimeout(timer.current)
    timer.current = popup.setTimeout(hide, 2200)
  }
  const onKey = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'Escape') exit(true)
    else if (event.key === ' ' && popup.document.activeElement?.tagName !== 'BUTTON') toggle()
    else if (event.key === 'ArrowLeft') skip(-10)
    else if (event.key === 'ArrowRight') skip(10)
    else return
    event.preventDefault()
    wake()
  })

  useEffect(() => {
    popup.document.title = 'KuriTV 画中画'
    popup.addEventListener('keydown', onKey)
    popup.addEventListener('blur', scrub.cancel)
    wake()
    return () => {
      popup.clearTimeout(timer.current)
      popup.removeEventListener('keydown', onKey)
      popup.removeEventListener('blur', scrub.cancel)
      scrub.cancel()
    }
  }, [popup])

  useLayoutEffect(() => {
    const source = video.current
    const surface = canvas.current
    const context = surface?.getContext('2d', { alpha: false })
    if (!source || !surface || !context) return
    let animation = 0
    let lastTime = -1
    const draw = () => {
      if (source.readyState < 2 || source.currentTime === lastTime) return
      context.drawImage(source, 0, 0, surface.width, surface.height)
      lastTime = source.currentTime
    }
    const refresh = () => {
      if (!source.videoWidth || !source.videoHeight) return
      const scale = Math.min((popup.devicePixelRatio * popup.innerWidth) / source.videoWidth, 1)
      surface.width = Math.round(source.videoWidth * scale)
      surface.height = Math.round(source.videoHeight * scale)
      lastTime = -1
      draw()
    }
    const updateRatio = () => {
      if (source.videoWidth && source.videoHeight) {
        void controls.size(source.videoWidth / source.videoHeight).catch((e) => notify(readable(e)))
        refresh()
      }
    }
    const tick = () => {
      draw()
      if (!source.paused) animation = popup.requestAnimationFrame(tick)
    }
    const resume = () => {
      popup.cancelAnimationFrame(animation)
      tick()
    }
    updateRatio()
    resume()
    source.addEventListener('play', resume)
    source.addEventListener('seeked', refresh)
    source.addEventListener('loadeddata', refresh)
    source.addEventListener('resize', updateRatio)
    popup.addEventListener('resize', refresh)
    return () => {
      popup.cancelAnimationFrame(animation)
      popup.removeEventListener('resize', refresh)
      source.removeEventListener('play', resume)
      source.removeEventListener('seeked', refresh)
      source.removeEventListener('loadeddata', refresh)
      source.removeEventListener('resize', updateRatio)
    }
  }, [popup, video, activeVideoKey, controls, notify])

  function begin(event: PointerEvent, corner?: Corner) {
    if (event.button !== 0) return
    if (!corner && !isMac) {
      void controls.drag().catch((e) => notify(readable(e)))
      return
    }
    event.currentTarget.setPointerCapture(event.pointerId)
    gesture.current = {
      corner,
      width: popup.innerWidth,
      x: corner ? event.screenX : event.clientX,
      y: corner ? event.screenY : event.clientY,
    }
  }
  function move(event: PointerEvent) {
    wake()
    const start = gesture.current
    if (!start) return
    const { corner, width, x, y } = start
    const dx = event.screenX - x
    const dy = event.screenY - y
    if (!corner) {
      void controls.drag([x, y]).catch((e) => notify(readable(e)))
      return
    }
    const source = video.current
    if (!source?.videoWidth || !source.videoHeight) return
    const ratio = source.videoWidth / source.videoHeight
    const horizontal = corner.endsWith('w') ? -dx : dx
    const vertical = corner.startsWith('n') ? -dy : dy
    const change = ((horizontal * ratio + vertical) * ratio) / (ratio * ratio + 1)
    void controls.size(ratio, [corner, width + change]).catch((e) => notify(readable(e)))
  }
  function finish() {
    const start = gesture.current
    gesture.current = null
    const source = video.current
    if (start && !start.corner && source?.videoWidth && source.videoHeight) {
      void controls.size(source.videoWidth / source.videoHeight).catch((e) => notify(readable(e)))
    }
    wake()
  }
  const seekable = duration > 0
  return createPortal(
    <div
      className="floating"
      data-visible={visible}
      onPointerMove={move}
      onPointerLeave={hide}
      onLostPointerCapture={finish}
      onContextMenu={(e) => e.preventDefault()}
    >
      <style>{styles}</style>
      <canvas ref={canvas} onPointerDown={(event) => begin(event)} onDoubleClick={() => exit(true)} />
      <div
        className="controls"
        onClick={(event) => {
          if (event.detail) (popup.document.activeElement as HTMLElement)?.blur()
        }}
      >
        <button className="close" aria-label="关闭画中画" onClick={() => exit(false)}>
          <X />
        </button>
        <button className="restore" aria-label="返回播放器" onClick={() => exit(true)}>
          <PictureInPicture />
        </button>
        <div className="transport">
          {seekable && (
            <button aria-label="快退 10 秒" onClick={() => skip(-10)}>
              <RotateCcw />
              <span>10</span>
            </button>
          )}
          <button className="toggle" aria-label={paused ? '播放' : '暂停'} onClick={toggle}>
            {paused ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}
          </button>
          {seekable && (
            <button aria-label="快进 10 秒" onClick={() => skip(10)}>
              <RotateCw />
              <span>10</span>
            </button>
          )}
        </div>
        {seekable && (
          <div className="progress">
            <span>{clock(time)}</span>
            <Timeline time={time} duration={duration} scrub={scrub} cached={[]} onStart={wake} />
            <span>−{clock(duration - time)}</span>
          </div>
        )}
      </div>
      {corners.map((corner) => (
        <div key={corner} className={'corner ' + corner} onPointerDown={(event) => begin(event, corner)} />
      ))}
    </div>,
    popup.document.body,
  )
}
