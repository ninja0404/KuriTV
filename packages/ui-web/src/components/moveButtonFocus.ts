import type { KeyboardEvent } from 'react'

export function moveButtonFocus(event: KeyboardEvent<HTMLElement>) {
  if (
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.nativeEvent.isComposing ||
    event.defaultPrevented
  )
    return
  if (!['Home', 'End', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
  const group = event.currentTarget
  const cards = group.matches('.rail, .card-grid, [data-virtual-grid]')
  if (cards && !(event.target as Element).matches('.face')) return
  if (group.hasAttribute('data-virtual-grid') && !event.key.startsWith('Arrow')) return
  const buttons = Array.from(
    group.querySelectorAll<HTMLButtonElement>(cards ? '.card > .face' : ':scope > button:enabled'),
  )
  const index = buttons.indexOf(event.target as HTMLButtonElement)
  if (index < 0) return
  if (group.classList.contains('rail') && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) return
  const top = buttons[0].getBoundingClientRect().top
  const columns = buttons.findIndex((button) => button.getBoundingClientRect().top > top + 1)
  const row = columns > 0 ? columns : 1
  const destination: Record<string, number> = {
    Home: 0,
    End: buttons.length - 1,
    ArrowLeft: index - 1,
    ArrowRight: index + 1,
    ArrowUp: index - row,
    ArrowDown: index + row,
  }
  event.preventDefault()
  const target = buttons[Math.max(0, Math.min(buttons.length - 1, destination[event.key]))]
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}
