import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Download } from 'lucide-react'
import { formatQualityShort, isPlaylist, type Line, type Program } from '@kuritv/core'
import { Choices } from '../components'
import { cn } from '../lib/cn'
import { useRuntime } from '../runtime'
import { EpisodeList } from './EpisodeList'

function useDownloadHeights(episodes: Program[], current: number) {
  const { inspectStream, streamHeights, streamVariant } = useRuntime()
  const { declared, urls } = useMemo(() => {
    const declared = new Set<number>()
    const urls = new Set<string>()
    const lines = new Set<Line>()
    for (const episode of [episodes[current], ...episodes]) {
      for (const route of episode.routes) {
        if (route.height) declared.add(route.height)
        for (const height of streamHeights(route.url)) {
          if (streamVariant(route.url, height)) declared.add(height)
        }
        const line = route.film.lines[route.line]
        if (lines.has(line) || !isPlaylist(route.url)) continue
        lines.add(line)
        urls.add(route.url)
      }
    }
    return { declared, urls }
  }, [episodes, current, streamHeights, streamVariant])
  const [levels, setLevels] = useState(declared)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (!urls.size) return
    const controller = new AbortController()
    const { signal } = controller
    const heights = new Set(declared)
    const checks = Array.from(urls, async (url) => {
      const values = await inspectStream(url, signal)
      if (signal.aborted) return
      const before = heights.size
      for (const h of values) heights.add(h)
      if (heights.size > before) setLevels(new Set(heights))
    })
    void Promise.allSettled(checks).then((results) => {
      if (!signal.aborted) setFailed(results.every((r) => r.status === 'rejected'))
    })
    return () => controller.abort()
  }, [inspectStream, declared, urls])
  return { heights: [...levels].sort((a, b) => b - a), failed }
}

export function DownloadOptions(props: {
  episodes: Program[]
  current: number
  start: (episodes: Program[], height?: number) => void
  cancel: () => void
}) {
  const [{ episodes, current }] = useState(() => ({ episodes: props.episodes, current: props.current }))
  const [selected, setSelected] = useState(() => new Set([current]))
  const [height, setHeight] = useState(0)
  const { heights, failed } = useDownloadHeights(episodes, current)

  function toggle(index: number) {
    const next = new Set(selected)
    if (!next.delete(index)) next.add(index)
    setSelected(next)
  }

  const quality = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    quality.current?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus()
  }, [])

  const multiple = episodes.length > 1
  return (
    <div className="download-options">
      <div ref={quality} className="row flex-wrap gap-4">
        <h4 className="m-0 text-[15px]">下载画质</h4>
        <Choices
          label="下载画质"
          variant="ranges"
          value={height}
          items={[[0, '自动'], ...heights.map((h) => [h, formatQualityShort(h)] as const)]}
          onChoose={setHeight}
        />
      </div>
      {failed && !heights.length && (
        <small className="mt-2 block text-muted" role="status">
          暂时无法读取画质，下载时会重新检测
        </small>
      )}
      {multiple && (
        <EpisodeList
          episodes={episodes}
          current={current}
          selected={selected}
          onSelect={toggle}
          onToggleAll={() => setSelected(new Set(selected.size === episodes.length ? [] : episodes.keys()))}
        />
      )}
      <div className={cn('row end mt-[22px]')}>
        <button className="secondary" onClick={props.cancel}>
          取消
        </button>
        <button
          className="primary small"
          disabled={!selected.size}
          onClick={() =>
            props.start(
              episodes.filter((_, i) => selected.has(i)),
              height || undefined,
            )
          }
        >
          <Download size={16} />
          开始下载{multiple && selected.size > 0 ? ` · ${selected.size} 集` : ''}
        </button>
      </div>
    </div>
  )
}
