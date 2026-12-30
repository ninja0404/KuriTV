import { useLayoutEffect, useRef } from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { groupId, type Entry, type Film } from '@kuritv/core'
import { Icon, moveButtonFocus } from '../components'
import { cn } from '../lib/cn'
import type { Browse } from './browse'
import { Card } from './Card'

export function Shelf({
  title,
  groups,
  actions,
  entries,
  more,
}: {
  title: string
  groups: Film[][]
  actions: Browse
  entries?: Entry[]
  more?: () => void
}) {
  const rail = useRef<HTMLDivElement>(null)
  const pager = useRef<HTMLDivElement>(null)
  const marker = useRef<HTMLSpanElement>(null)
  const stride = useRef(0)
  const pending = useRef<number | null>(null)
  const release = () => {
    pending.current = null
  }
  useLayoutEffect(() => {
    const row = rail.current
    const controls = pager.current
    const thumb = marker.current
    if (!row || !controls || !thumb) return
    const [prev, next] = controls.querySelectorAll('button')
    let limit = 0
    let travel = 0
    const update = () => {
      if (controls.hidden || row.scrollWidth - row.clientWidth !== limit) return
      const x = Math.min(limit, Math.max(0, row.scrollLeft))
      if (pending.current !== null && Math.abs(x - pending.current) <= 1) release()
      thumb.style.transform = `translateX(${(x / limit) * travel}%)`
      const position = pending.current ?? x
      const first = String(position <= 1)
      const last = String(position >= limit - 1)
      if (prev.getAttribute('aria-disabled') !== first) prev.setAttribute('aria-disabled', first)
      if (next.getAttribute('aria-disabled') !== last) next.setAttribute('aria-disabled', last)
    }
    const measure = () => {
      const atEnd = limit > 1 && next.getAttribute('aria-disabled') === 'true'
      release()
      limit = row.scrollWidth - row.clientWidth
      const columns = Number(getComputedStyle(row).getPropertyValue('--columns'))
      controls.hidden = limit <= 1 || groups.length <= columns
      stride.current = controls.hidden ? 0 : (limit * columns) / (groups.length - columns)
      if (controls.hidden) return
      if (atEnd) row.scrollTo({ left: limit, behavior: 'instant' })
      const fraction = Math.min(0.4, Math.max(0.16, row.clientWidth / row.scrollWidth))
      thumb.style.width = `${fraction * 100}%`
      travel = 100 / fraction - 100
      update()
    }
    const observer = new ResizeObserver(measure)
    observer.observe(row)
    row.addEventListener('scroll', update)
    measure()
    return () => {
      observer.disconnect()
      row.removeEventListener('scroll', update)
    }
  }, [groups.length])
  function move(direction: number) {
    const row = rail.current!
    const limit = row.scrollWidth - row.clientWidth
    const step = stride.current
    if (!step) return
    const x = pending.current ?? Math.max(0, Math.min(limit, row.scrollLeft))
    const page = direction > 0 ? Math.floor((x + 1) / step) + 1 : Math.ceil((x - 1) / step) - 1
    const left = Math.max(0, Math.min(limit, page * step))
    if (Math.abs(left - x) <= 1) return
    pending.current = left
    row.scrollTo({ left })
  }
  if (!groups.length) return null
  return (
    <section
      className={cn(
        'shelf',
        entries && 'horizontal',
        entries?.length === 1 && 'single-resume',
      )}
    >
      <div className="section-head">
        <h2>{title}</h2>
        <div className="row gap-[18px]">
          {more && (
            <button className="text-button min-h-9 text-[13px]" onClick={more}>
              查看全部
            </button>
          )}
          <div
            ref={pager}
            role="group"
            aria-label={title + ' 翻页'}
            className="shelf-pager"
            onKeyDown={(event) => {
              if (event.altKey || event.ctrlKey || event.metaKey) return
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              move(event.key === 'ArrowRight' ? 1 : -1)
            }}
          >
            <Icon icon={ChevronLeft} label={title + ' 上一页'} tooltip={false} onClick={() => move(-1)} />
            <span
              className="shelf-track mx-0.5 h-1 w-[clamp(42px,4.25vw,62px)] rounded-[2px] bg-[#ffffff24]"
              aria-hidden="true"
            >
              <span ref={marker} className="block h-full rounded-[inherit] bg-accent" />
            </span>
            <Icon icon={ChevronRight} label={title + ' 下一页'} tooltip={false} onClick={() => move(1)} />
          </div>
        </div>
      </div>
      <div className="rail" ref={rail} onKeyDown={moveButtonFocus} onWheel={release} onPointerDown={release} onFocus={release}>
        {groups.map((group, i) => (
          <Card key={groupId(group[0])} group={group} actions={actions} entry={entries?.[i]} />
        ))}
      </div>
    </section>
  )
}
