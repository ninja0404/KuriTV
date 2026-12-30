import { useState } from 'react'
import { Heart, History, Trash2 } from 'lucide-react'
import { filmId, variants } from '@kuritv/core'
import { ConfirmDialog, Empty, FilterField, moveButtonFocus } from '../components'
import { Card, type Browse } from '../films'
import type { useLibrary } from './useLibrary'

export function Personal({
  page,
  library,
  actions,
  navigate,
  confirm,
  setConfirm,
}: {
  page: string
  library: ReturnType<typeof useLibrary>
  actions: Browse
  navigate: (page: string) => void
  confirm: boolean
  setConfirm: (value: boolean) => void
}) {
  const { history, setHistory, removeHistory, favorites } = library
  const [filter, setFilter] = useState('')
  const watching = page === '观看历史'
  const items = watching ? history.map(({ film }) => film) : favorites
  const query = filter.trim().toLowerCase()
  const results = items.flatMap((film, index) =>
    film.title.toLowerCase().includes(query) || film.en?.toLowerCase().includes(query)
      ? [{ film, index }]
      : [],
  )
  return (
    <>
      <div className="content page narrow library">
        <div className="section-head flex-wrap">
          <div className="flex items-baseline gap-3">
            <h1>{page}</h1>
            {!!items.length && (
              <small className="tabular-nums">
                {query ? results.length + ' / ' : ''}
                {items.length} 部
              </small>
            )}
          </div>
          {!!items.length && (
            <div className="row max-[590px]:w-full [&>label]:max-[590px]:flex-1">
              <FilterField
                aria-label={watching ? '筛选观看历史' : '筛选收藏'}
                placeholder="筛选片名"
                value={filter}
                onChange={setFilter}
              />
              {watching && (
                <button className="text-button min-h-9 px-2" onClick={() => setConfirm(true)}>
                  <Trash2 size={16} />
                  清空历史
                </button>
              )}
            </div>
          )}
        </div>
        {!!items.length && !results.length && (
          <p role="status" className="muted">
            没有匹配的影片
          </p>
        )}
        <div className="grid card-grid personal-list" onKeyDown={moveButtonFocus}>
          {results.map(({ film: f, index: i }) => (
            <Card
              key={filmId(f)}
              group={variants(f)}
              actions={actions}
              personal
              entry={watching ? history[i] : actions.progress(f)}
              remove={watching ? () => removeHistory(i) : undefined}
            />
          ))}
        </div>
        {!items.length && (
          <Empty icon={watching ? History : Heart}>
            {watching ? '还没有观看记录' : '还没有收藏影片'}
            <button className="secondary" onClick={() => navigate('精选')}>
              去选片
            </button>
          </Empty>
        )}
      </div>

      {confirm && (
        <ConfirmDialog
          title="清空观看历史"
          confirmLabel="确认清空"
          onCancel={() => setConfirm(false)}
          onConfirm={() => {
            setHistory([])
            setConfirm(false)
          }}
        >
          <p>将移除全部本地观看记录和续播进度，无法恢复。</p>
        </ConfirmDialog>
      )}
    </>
  )
}
