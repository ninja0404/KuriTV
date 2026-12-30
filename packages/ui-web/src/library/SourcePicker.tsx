import { useEffect, useRef, useState } from 'react'
import { Check } from 'lucide-react'
import { sourceAccess, sourceUrlKey, type ManagedSource, type Source } from '@kuritv/core'
import { FilterField } from '../components'
import { matchesSource, SourceInfo } from './SourceInfo'

export function SourcePicker({
  choices,
  onBack,
  onImport,
}: {
  choices: Source[]
  onBack: () => void
  onImport: (items: ManagedSource[]) => void
}) {
  const [chosen, setChosen] = useState(() => new Set<string>())
  const [focusedChoice, setFocusedChoice] = useState(0)
  const [filter, setFilter] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const filtered = choices.filter((s) => matchesSource(s, filter))
  const checked = filtered.length > 0 && filtered.every((s) => chosen.has(sourceUrlKey(s.url)))
  const selectionLabel = filter.trim() ? ['全选筛选结果', '取消选中筛选结果'] : ['全选', '取消全选']
  function select(items: Source[], value: boolean) {
    const next = new Set(chosen)
    for (const item of items) {
      const key = sourceUrlKey(item.url)
      if (value) next.add(key)
      else next.delete(key)
    }
    setChosen(next)
  }

  useEffect(() => {
    search.current?.focus()
  }, [])
  return (
    <div className="stack source-form grid grid-cols-1 gap-3.5">
      <FilterField
        ref={search}
        aria-label="筛选待导入片源"
        placeholder="筛选名称或域名"
        value={filter}
        onChange={(value) => {
          setFilter(value)
          setFocusedChoice(0)
        }}
      />
      <div className="section-head selection-count m-0 text-[14px]">
        <small role="status">
          {filtered.length} 个可选 · 已选 {chosen.size}
        </small>
        <button
          type="button"
          className="text-button"
          disabled={!filtered.length}
          onClick={() => select(filtered, !checked)}
        >
          {selectionLabel[checked ? 1 : 0]}
        </button>
      </div>
      <div
        className="import-list grid h-[min(40vh,384px)] grid-cols-1 content-start gap-1 overflow-y-auto overscroll-contain"
        key={filter}
        role="group"
        aria-label="可导入片源"
        onKeyDown={(e) => {
          if (!(e.target instanceof HTMLInputElement)) return
          const last = filtered.length - 1
          switch (e.key) {
            case 'Enter':
              e.preventDefault()
              e.target.click()
              return
            case 'ArrowDown':
            case 'ArrowUp':
            case 'Home':
            case 'End': {
              e.preventDefault()
              const index = {
                Home: 0,
                End: last,
                ArrowDown: Math.min(last, focusedChoice + 1),
                ArrowUp: Math.max(0, focusedChoice - 1),
              }
              e.currentTarget.querySelectorAll('input')[index[e.key]]?.focus()
            }
          }
        }}
      >
        {filtered.map((s, i) => {
          const key = sourceUrlKey(s.url)
          return (
            <label
              key={key}
              className="relative flex cursor-pointer items-center gap-3 rounded-xl px-3 py-[9px] text-[14px] transition-colors duration-150 hover:bg-white/5"
            >
              <input
                type="checkbox"
                tabIndex={i === focusedChoice ? 0 : -1}
                onFocus={() => setFocusedChoice(i)}
                checked={chosen.has(key)}
                onChange={(e) => select([s], e.target.checked)}
              />
              <Check size={15} />
              <SourceInfo source={s} />
            </label>
          )
        })}
        {!filtered.length && (
          <span role="status" className="py-5 text-center text-[14px] text-muted">
            没有匹配的片源
          </span>
        )}
      </div>

      <div className="row source-submit">
        <button type="button" className="secondary min-h-[42px]" onClick={onBack}>
          返回修改
        </button>
        <button
          type="button"
          className="primary min-h-[42px] flex-1"
          disabled={!chosen.size}
          onClick={() => {
            const imported: ManagedSource[] = []
            for (const item of choices) {
              const key = sourceUrlKey(item.url)
              if (!chosen.has(key)) continue
              if (item.kind !== 'cms' && item.kind !== 'm3u') continue
              const access = sourceAccess(item)
              imported.push({
                name: item.name,
                kind: item.kind,
                url: key,
                ...(item.kind === 'cms' && item.categories ? { categories: item.categories } : {}),
                ...(access === 'proxy' ? { access: 'proxy' as const } : {}),
                enabled: true,
              })
            }
            onImport(imported)
          }}
        >
          导入所选 {chosen.size} 项
        </button>
      </div>
    </div>
  )
}
