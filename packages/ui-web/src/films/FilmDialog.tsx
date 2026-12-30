import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  availableFilms,
  clock,
  downloadTarget,
  episodeQueue,
  isCollection,
  releaseDate,
  resumeTime,
  startEpisode,
  type Entry,
  type Film,
} from '@kuritv/core'
import { ChevronDown } from 'lucide-react'
import { Choices, Dialog } from '../components'
import { Artwork } from './Artwork'
import { focusedPlaybackTrigger, type Browse } from './browse'
import { DownloadOptions } from './DownloadOptions'
import { EpisodeList } from './EpisodeList'
import { hasEpisodes } from './episodes'
import { WatchActions } from './WatchActions'

export function FilmDialog({
  group,
  actions,
  entry,
  rate,
  showSummary = false,
  close,
}: {
  group: Film[]
  actions: Browse
  entry?: Entry
  rate?: number
  showSummary?: boolean
  close: () => void
}) {
  const [film] = useState(
    () => group.find((f) => f.image && f.summary) ?? group.find((f) => f.image) ?? group[0],
  )
  const [summary] = useState(() => {
    const longest = group.reduce((best, item) => {
      const text = item.summary?.trim() ?? ''
      return text.length > best.length ? text : best
    }, '')
    return longest || film.en?.trim() || ''
  })
  const rating = useMemo(() => {
    if (rate && rate > 0) return rate
    return group.reduce((best, item) => Math.max(best, item.rating ?? 0), 0) || undefined
  }, [group, rate])
  const area = useMemo(() => group.find((f) => f.area?.trim())?.area?.trim() ?? '', [group])
  const director = useMemo(() => group.find((f) => f.director?.trim())?.director?.trim() ?? '', [group])
  const cast = useMemo(() => group.find((f) => f.cast?.trim())?.cast?.trim() ?? '', [group])
  const available = useMemo(() => availableFilms(group, actions.sources), [group, actions.sources])
  const formats =
    available.some(hasEpisodes) && available.some((f) => f.lines.some((line) => isCollection(f, line)))
  const [collection, setCollection] = useState(
    () => !!entry && !!entry.film.lines[entry.line] && isCollection(entry.film, entry.film.lines[entry.line]),
  )
  const episodes = useMemo(
    () => episodeQueue(available, formats && collection),
    [available, formats, collection],
  )
  const [trigger] = useState(focusedPlaybackTrigger)
  const [downloading, setDownloading] = useState(false)
  const [expanded, setExpanded] = useState(showSummary)
  const [longSummary, setLongSummary] = useState(false)
  const summaryRef = useRef<HTMLParagraphElement>(null)
  useLayoutEffect(() => {
    const text = summaryRef.current
    if (!text) return
    const measure = () =>
      setLongSummary(text.scrollHeight > parseFloat(getComputedStyle(text).lineHeight) * 3 + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(text)
    return () => observer.disconnect()
  }, [downloading])
  const downloadRef = useRef<HTMLButtonElement>(null)
  const returning = useRef(false)
  useLayoutEffect(() => {
    if (!downloading && returning.current) downloadRef.current?.focus()
    returning.current = downloading
  }, [downloading])
  const resume = entry && startEpisode(episodes, entry)
  const current = resume ? episodes.findIndex((item) => item.routes.includes(resume)) : -1
  const hasEpisodeGrid = episodes.length > 1
  const collapsible = longSummary || (hasEpisodeGrid && !!(director || cast))
  const metaText = [
    releaseDate(group[0], group) ?? film.year,
    area,
    film.genre,
    formats || (hasEpisodeGrid && /^第\s*\d+\s*[集话]$/.test(film.note ?? '')) ? '' : film.note,
  ]
    .filter(Boolean)
    .join(' · ')
  const position = current >= 0 ? resumeTime(entry) : 0
  const watch = (index: number, restart = false) => {
    const route = current === index ? resume : episodes[index]?.routes[0]
    if (route) {
      const { film, line, ep } = route
      actions.watch(
        group,
        {
          film,
          line,
          ep,
          time: !restart && current === index ? position : 0,
          duration: current === index ? entry?.duration || 0 : 0,
        },
        trigger,
      )
    } else actions.watch(group, undefined, trigger)
    close()
  }
  return (
    <Dialog
      title={film.title}
      onClose={close}
      onEscape={downloading ? () => setDownloading(false) : undefined}
      wide
    >
      {downloading && actions.download ? (
        <DownloadOptions
          episodes={episodes}
          current={Math.max(current, 0)}
          cancel={() => setDownloading(false)}
          start={(items, height) => {
            actions.download!(downloadTarget(film, group), items, height)
            close()
          }}
        />
      ) : (
        <>
          <div className="film-overview">
            {film.image && (
              <div className="film-art" aria-hidden="true">
                <Artwork film={film} group={group} sources={actions.sources} eager landscape />
              </div>
            )}
            <div className="facts">
              {rating && <strong className="text-selected-text">豆瓣 {rating.toFixed(1)}</strong>}
              {metaText && <span>{metaText}</span>}
            </div>
            {position > 0 && (
              <div className="row mt-3 text-[13px] tabular-nums">
                <span className="truncate">
                  上次看到{' '}
                  {[hasEpisodeGrid && episodes[current].name, clock(position)].filter(Boolean).join(' · ')}
                </span>
                <button className="text-button min-h-8 shrink-0" onClick={() => watch(current, true)}>
                  从头播放
                </button>
              </div>
            )}
            <WatchActions
              resume={position > 0}
              liked={actions.liked(film)}
              onWatch={() => watch(Math.max(current, 0))}
              onFavorite={() => actions.favorite(film, group)}
              downloadRef={downloadRef}
              onDownload={actions.download && episodes.length ? () => setDownloading(true) : undefined}
            />
          </div>
          {summary && (
            <p ref={summaryRef} className="film-summary" data-collapsed={!expanded}>
              {summary}
            </p>
          )}
          {(director || cast) && (expanded || !collapsible) && (
            <dl className="film-credits">
              {director && (
                <>
                  <dt>导演</dt>
                  <dd>{director}</dd>
                </>
              )}
              {cast && (
                <>
                  <dt>主演</dt>
                  <dd>{cast}</dd>
                </>
              )}
            </dl>
          )}
          {collapsible && (
            <button
              className="text-button disclosure mt-1 min-h-8 gap-1 text-[13px]"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? '收起' : longSummary ? '展开简介' : '演职人员'}
              <ChevronDown size={14} />
            </button>
          )}
          {formats && (
            <Choices
              variant="ranges"
              label="播放方式"
              value={collection ? 1 : 0}
              items={[
                [0, '分集'],
                [1, '合集'],
              ]}
              onChoose={(value) => setCollection(value === 1)}
            />
          )}
          {hasEpisodeGrid && <EpisodeList episodes={episodes} current={current} onSelect={watch} />}
        </>
      )}
    </Dialog>
  )
}
