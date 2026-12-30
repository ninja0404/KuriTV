import { useLayoutEffect, useRef } from 'react'

export function useSelectionIndicator<T extends HTMLElement>(value: string | number, enabled = true) {
  const container = useRef<T>(null)
  useLayoutEffect(() => {
    if (!enabled) return
    const el = container.current!
    function move() {
      const active = el.querySelector<HTMLElement>(
        ':scope > [aria-pressed=true],:scope > [aria-current=page]',
      )
      if (!active) {
        el.removeAttribute('data-selected')
        return
      }
      const bar = el.tagName === 'NAV'
      const w = bar ? 20 : active.offsetWidth
      el.style.setProperty('--mark-x', active.offsetLeft + (active.offsetWidth - w) / 2 + 'px')
      el.style.setProperty(
        '--mark-y',
        active.offsetTop + (bar ? Math.round(active.offsetHeight / 2) + 18 : 0) + 'px',
      )
      el.style.setProperty('--mark-width', w + 'px')
      el.style.setProperty('--mark-height', (bar ? 3 : active.offsetHeight) + 'px')
      el.dataset.selected = ''
    }
    move()
    const resize = new ResizeObserver(move)
    resize.observe(el)
    return () => resize.disconnect()
  }, [value, enabled])
  return container
}
