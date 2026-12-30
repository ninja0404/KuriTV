import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Program } from '@kuritv/core'
import { Choices, moveButtonFocus } from '../components'
import { cn } from '../lib/cn'

export function EpisodeList({
  episodes,
  current,
  onSelect,
  selected,
  onToggleAll,
  embedded = false,
}: {
  episodes: Program[]
  current: number
  onSelect: (i: number) => void
  selected?: ReadonlySet<number>
  onToggleAll?: () => void
  embedded?: boolean
}) {
  const size = 50
  const page = Math.max(0, Math.floor(current / size))
  const [range, setVisible] = useState(page)
  const visible = Math.min(range, Math.max(0, Math.ceil(episodes.length / size) - 1))
  useEffect(() => setVisible(page), [page])
  const start = visible * size
  const ranges = Array.from(
    { length: Math.ceil(episodes.length / size) },
    (_, i) => [i, i * size + 1 + ' – ' + Math.min((i + 1) * size, episodes.length)] as const,
  )
  const rows = episodes.slice(start, start + size)
  const currentTile = useRef<HTMLButtonElement>(null)
  const jumpToCurrent = useRef(false)
  const tabStop = current >= start && current < start + rows.length ? current : start
  useLayoutEffect(() => {
    const el = currentTile.current
    if (!el) return
    if (jumpToCurrent.current) {
      el.focus()
      jumpToCurrent.current = false
    }
    const parent = el.closest('.player-panel,dialog')
    if (parent && el.getBoundingClientRect().bottom > parent.getBoundingClientRect().bottom - 10)
      parent.scrollTop += el.getBoundingClientRect().bottom - parent.getBoundingClientRect().bottom + 24
  }, [current, visible])
  const titled = rows.some((item) => item.caption)
  const numeric = rows.some((item) => item.number !== undefined)
  return (
    <section className={cn('episode-list', embedded ? 'mt-3' : 'mt-5 border-t border-line pt-[17px]')}>
      <div className="episode-heading mb-[15px] flex flex-wrap items-center justify-between gap-3">
        <h4 className="m-0 flex items-center gap-[9px] p-0 text-[16px] text-white">
          {!embedded && <span>选集</span>}
          <small className="text-[13px] font-normal whitespace-nowrap text-muted">
            {selected ? `已选 ${selected.size} / ${episodes.length} 集` : `共 ${episodes.length} 集`}
          </small>
          {!selected && current >= 0 && page !== visible && (
            <button
              className="text-button text-selected-text"
              onClick={() => {
                jumpToCurrent.current = true
                setVisible(page)
              }}
            >
              回到当前集
            </button>
          )}
          {selected && (
            <button className="text-button ml-1.5 text-[14px] text-selected-text" onClick={onToggleAll}>
              {selected.size === episodes.length ? '取消全选' : '全选'}
            </button>
          )}
        </h4>
        {ranges.length > 1 && (
          <Choices variant="ranges" label="集数范围" items={ranges} value={visible} onChoose={setVisible} />
        )}
      </div>
      <div
        onKeyDown={moveButtonFocus}
        className={cn('episodes', titled ? 'titled' : numeric ? 'numbers' : 'names')}
      >
        {rows.map((item, i) => (
          <button
            type="button"
            key={item.url + item.name}
            className={numeric && !item.number ? 'special' : undefined}
            ref={current === start + i ? currentTile : undefined}
            aria-label={item.name}
            tabIndex={start + i === tabStop ? 0 : -1}
            aria-pressed={selected ? selected.has(start + i) : current === start + i}
            onClick={() => onSelect(start + i)}
          >
            {titled && item.number ? (
              <>
                <span>{String(item.number).padStart(2, '0')}</span>
                {item.caption}
              </>
            ) : item.number ? (
              String(item.number).padStart(2, '0')
            ) : (
              item.name
            )}
          </button>
        ))}
      </div>
    </section>
  )
}
