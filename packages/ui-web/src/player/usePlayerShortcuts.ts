import { useEffect, useEffectEvent } from 'react'
import { isDesktopBack, useRuntime } from '../runtime'

export function usePlayerShortcuts(handlers: Record<string, () => void> | null, wake: (key: string) => void) {
  const { platform } = useRuntime()
  const key = useEffectEvent((e: KeyboardEvent) => {
    if (
      !handlers ||
      e.defaultPrevented ||
      e.isComposing ||
      document.querySelector('dialog[open]') ||
      (e.target instanceof HTMLElement &&
        (e.target.isContentEditable || e.target.matches('textarea, select, input:not([type=range])'))) ||
      (e.repeat && !['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ',', '.'].includes(e.key))
    )
      return
    if (e.target instanceof HTMLInputElement && e.key.startsWith('Arrow')) return
    if (e.target instanceof HTMLButtonElement && e.key === ' ' && e.target.matches(':focus-visible')) return
    const back = platform.id === 'desktop' && isDesktopBack(e)
    if (!back && (e.ctrlKey || e.metaKey || e.altKey)) return

    const name = back ? 'escape' : e.key.toLowerCase()
    if (!Object.hasOwn(handlers, name)) return
    handlers[name]()
    e.preventDefault()
    wake(name)
  })
  useEffect(() => {
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])
}
