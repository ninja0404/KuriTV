import { useEffectEvent, useLayoutEffect, useRef } from 'react'

export function useAutoLoad(
  enabled: boolean,
  load: () => void,
  resetKey: string,
  visible: number,
  requireScroll: boolean,
) {
  const marker = useRef<HTMLDivElement>(null)
  const progress = useRef({ resetKey, visible, attempts: 0 })
  const lastMotion = useRef(-Infinity)
  const check = useRef<() => void>(null)
  const loadNext = useEffectEvent(load)

  useLayoutEffect(() => {
    const target = marker.current
    const root = target?.closest<HTMLElement>('.scroll')
    if (!enabled || !target || !root) return
    let frame = 0
    let sent = false
    let manual = false
    let top = root.scrollTop
    const schedule = (down = false) => {
      if (sent) return
      manual ||= down
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        const resume = manual
        manual = false
        if (document.hidden || target.closest('[inert]') || !root.clientHeight) return
        if (root.scrollHeight - root.scrollTop - root.clientHeight > 320) return
        if (!resume && (requireScroll || progress.current.attempts >= 2)) return
        sent = true
        progress.current.attempts++
        loadNext()
      })
    }
    check.current = () => {
      sent = false
      schedule()
    }
    const motion = () => {
      const now = performance.now()
      schedule(requireScroll || now - lastMotion.current > 180)
      lastMotion.current = now
    }
    const scroll = () => {
      if (root.scrollTop > top) motion()
      top = root.scrollTop
    }
    const wheel = (e: WheelEvent) => {
      if (e.deltaY > 0 && !e.ctrlKey) motion()
    }
    let touchY: number | undefined
    const startTouch = (e: TouchEvent) => {
      touchY = e.touches.length === 1 ? e.touches[0].clientY : undefined
    }
    const moveTouch = (e: TouchEvent) => {
      if (touchY === undefined || e.touches.length !== 1 || touchY - e.touches[0].clientY < 16) return
      touchY = undefined
      motion()
    }
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.repeat || !['PageDown', 'End', 'ArrowDown'].includes(e.key)) return
      if (e.target instanceof Element && e.target.closest('input,textarea,select,[contenteditable]')) return
      schedule(true)
    }
    const refresh = () => schedule()
    const resize = new ResizeObserver(refresh)
    resize.observe(root)
    if (target.parentElement) resize.observe(target.parentElement)
    const visibility = new MutationObserver(refresh)
    for (let el: Element | null = root; el; el = el.parentElement)
      visibility.observe(el, { attributeFilter: ['inert'] })
    root.addEventListener('scroll', scroll)
    root.addEventListener('wheel', wheel, { passive: true })
    root.addEventListener('touchstart', startTouch, { passive: true })
    root.addEventListener('touchmove', moveTouch, { passive: true })
    document.addEventListener('keydown', key)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      check.current = null
      cancelAnimationFrame(frame)
      resize.disconnect()
      visibility.disconnect()
      root.removeEventListener('scroll', scroll)
      root.removeEventListener('wheel', wheel)
      root.removeEventListener('touchstart', startTouch)
      root.removeEventListener('touchmove', moveTouch)
      document.removeEventListener('keydown', key)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [enabled, requireScroll])

  useLayoutEffect(() => {
    if (progress.current.resetKey !== resetKey || progress.current.visible !== visible)
      progress.current = { resetKey, visible, attempts: 0 }
    check.current?.()
  }, [enabled, requireScroll, resetKey, visible])
  return marker
}
