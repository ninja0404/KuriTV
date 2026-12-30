import { useLayoutEffect, useRef, useState } from 'react'
import { ChevronDown } from 'lucide-react'
import { Choices } from '../components'
import { cn } from '../lib/cn'

export function FilterRow({
  label,
  options,
  value,
  choose,
  expandable = true,
}: {
  label: string
  options: readonly string[]
  value: string
  choose: (option: string) => void
  expandable?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const scroller = useRef<HTMLDivElement>(null)
  const [scrollState, setScrollState] = useState({ overflowing: false, fadeLeft: false, fadeRight: false })
  const keySignature = options.join('|')

  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const sync = () => {
      if (expanded) {
        setScrollState((prev) =>
          prev.overflowing || prev.fadeLeft || prev.fadeRight
            ? { overflowing: false, fadeLeft: false, fadeRight: false }
            : prev,
        )
        return
      }
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      const overflowing = maxScroll > 1
      const fadeLeft = overflowing && el.scrollLeft > 2
      const fadeRight = overflowing && el.scrollLeft < maxScroll - 2
      setScrollState((prev) =>
        prev.overflowing === overflowing && prev.fadeLeft === fadeLeft && prev.fadeRight === fadeRight
          ? prev
          : { overflowing, fadeLeft, fadeRight },
      )
    }
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    if (el.firstElementChild) observer.observe(el.firstElementChild)
    el.addEventListener('scroll', sync, { passive: true })
    return () => {
      observer.disconnect()
      el.removeEventListener('scroll', sync)
    }
  }, [expanded, keySignature])

  useLayoutEffect(() => {
    if (expanded) return
    const el = scroller.current
    const active = el?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]')
    if (!el || !active) return
    const row = el.getBoundingClientRect()
    const choice = active.getBoundingClientRect()
    const pad = 22
    if (choice.left < row.left + pad) el.scrollLeft += choice.left - row.left - pad
    else if (choice.right > row.right - pad) el.scrollLeft += choice.right - row.right + pad
  }, [expanded, value, keySignature])

  const showToggle = expandable && (expanded || scrollState.overflowing)

  return (
    <div
      className={cn('filter-row flex items-start gap-2', !expanded && 'h-8')}
      data-expanded={expanded ? 'true' : undefined}
    >
      <div
        ref={scroller}
        className={cn(
          'filter-row-scroll -ml-2 min-w-0 flex-1',
          !expanded && 'h-8 overflow-x-auto overflow-y-hidden scroll-smooth',
        )}
        data-fade-left={scrollState.fadeLeft ? 'true' : undefined}
        data-fade-right={scrollState.fadeRight ? 'true' : undefined}
      >
        <Choices
          variant="facets"
          label={label}
          items={options.map((key) => [key, key === '全部' && label !== '频道' ? label : key])}
          value={value}
          onChoose={choose}
        />
      </div>
      {expandable && (
        <div className="flex h-8 w-[54px] shrink-0 items-center justify-end">
          {showToggle && (
            <button
              type="button"
              className="text-button disclosure h-8 w-full justify-end gap-0.5 overflow-clip text-[13px] whitespace-nowrap"
              aria-expanded={expanded}
              aria-label={(expanded ? '收起' : '更多') + label}
              onClick={() => setExpanded((v) => !v)}
            >
              {expanded ? '收起' : '更多'}
              <ChevronDown size={14} className="shrink-0 transition-transform duration-300 ease-spring-snappy" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
