import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  availableFilms,
  clock,
  downloadTarget,
  episodeQueue,
  filmId,
  isCollection,
  isShortDrama,
  matchingWorkMembers,
  readable,
  releaseDate,
  resumeTime,
  startEpisode,
  type Entry,
  type Film,
} from '@kuritv/core'
import { ChevronDown, LoaderCircle } from 'lucide-react'
import { Choices, Dialog } from '../components'
import { useRuntime } from '../runtime'
import { Artwork } from './Artwork'
import { focusedPlaybackTrigger, type Browse } from './browse'
import { DownloadOptions } from './DownloadOptions'
import { EpisodeList } from './EpisodeList'
import { collectionLabel, hasEpisodes } from './episodes'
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
  const client = useRuntime()
  const [film] = useState(
    () => group.find((f) => f.image && f.summary) ?? group.find((f) => f.image) ?? group[0],
  )
  const [extraMembers, setExtraMembers] = useState<Film[]>([])
  const [lookup, setLookup] = useState<'idle' | 'loading' | 'found' | 'empty' | 'error'>('idle')
  const [lookupError, setLookupError] = useState('')
  const lookupController = useRef<AbortController | null>(null)
  useEffect(() => () => lookupController.current?.abort(), [])

  const mergedGroup = useMemo(() => {
    if (!extraMembers.length) return group
    const seen = new Set(group.map(filmId))
    const added = extraMembers.filter((item) => {
      const id = filmId(item)
      if (seen.has(id)) return false
      seen.add(id)
      return true
    })
    return added.length ? [...group, ...added] : group
  }, [group, extraMembers])

  const [summary] = useState(() => {
    const longest = group.reduce((best, item) => {
      const text = item.summary?.trim() ?? ''
      return text.length > best.length ? text : best
    }, '')
    return longest || film.en?.trim() || ''
  })
  const rating = useMemo(() => {
    if (rate && rate > 0) return rate
    return mergedGroup.reduce((best, item) => Math.max(best, item.rating ?? 0), 0) || undefined
  }, [mergedGroup, rate])
  const area = useMemo(() => mergedGroup.find((f) => f.area?.trim())?.area?.trim() ?? '', [mergedGroup])
  const director = useMemo(
    () => mergedGroup.find((f) => f.director?.trim())?.director?.trim() ?? '',
    [mergedGroup],
  )
  const cast = useMemo(() => mergedGroup.find((f) => f.cast?.trim())?.cast?.trim() ?? '', [mergedGroup])
  const available = useMemo(() => availableFilms(mergedGroup, actions.sources), [mergedGroup, actions.sources])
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
  const short = useMemo(() => mergedGroup.some(isShortDrama), [mergedGroup])
  const collectionMember = useMemo(
    () => available.find((f) => f.lines.some((line) => isCollection(f, line))),
    [available],
  )
  const collectionLine = collectionMember?.lines.find((line) => isCollection(collectionMember, line))
  const singleCollectionText =
    collectionMember && collectionLine ? collectionLabel(collectionMember, collectionLine) : ''
  const singleShort = short && !formats && !hasEpisodeGrid && episodes.length === 1
  const knownDuration =
    (current >= 0 ? entry?.duration : 0) || available.find((f) => (f.duration ?? 0) > 0)?.duration || 0
  const cmsSources = useMemo(() => actions.sources.filter((s) => s.kind === 'cms'), [actions.sources])
  const canSearchSources = singleShort && film.source.kind === 'cms' && cmsSources.length > 0
  const collapsible = longSummary || (hasEpisodeGrid && !!(director || cast))
  const statusNote = singleShort
    ? singleCollectionText || '仅 1 集'
    : formats || (hasEpisodeGrid && /^第\s*\d+\s*[集话]$/.test(film.note ?? ''))
      ? ''
      : film.note
  const metaText = [
    releaseDate(mergedGroup[0], mergedGroup) ?? film.year,
    area,
    film.genre,
    statusNote,
    singleShort && knownDuration > 0 ? clock(knownDuration) : '',
  ]
    .filter(Boolean)
    .join(' · ')
  const position = current >= 0 ? resumeTime(entry) : 0

  async function searchMoreSources() {
    if (lookup === 'loading' || !cmsSources.length) return
    lookupController.current?.abort()
    const controller = new AbortController()
    lookupController.current = controller
    setLookup('loading')
    setLookupError('')
    try {
      const sourceByUrl = new Map(cmsSources.map((source) => [source.url, source]))
      const result = await client.streamSearch(
        {
          queries: cmsSources.map((source) => ({
            kind: source.kind,
            url: source.url,
            sourceName: source.name,
            query: film.title,
            page: 1,
          })),
          query: film.title,
          mode: 'search',
          concurrency: 6,
        },
        {},
        controller.signal,
      )
      if (controller.signal.aborted) return
      const incoming = result.groups.flatMap((item) =>
        item.members.map((member) => ({
          ...member,
          source: sourceByUrl.get(member.source.url) ?? member.source,
        })),
      )
      const matched = matchingWorkMembers(mergedGroup, incoming)
      const foundEpisodes = matched.some(hasEpisodes)
      const foundCollection =
        !singleCollectionText && matched.some((item) => item.lines.some((line) => isCollection(item, line)))
      if (matched.length) {
        setExtraMembers((prev) => [...prev, ...matched])
        if (foundEpisodes) setCollection(false)
      }
      setLookup(foundEpisodes || foundCollection ? 'found' : 'empty')
    } catch (error) {
      if (controller.signal.aborted) return
      setLookup('error')
      setLookupError(readable(error) || '查找分集失败，请重试')
    } finally {
      if (lookupController.current === controller) lookupController.current = null
    }
  }

  const watch = (index: number, restart = false) => {
    const route = current === index ? resume : episodes[index]?.routes[0]
    if (route) {
      const { film, line, ep } = route
      actions.watch(
        mergedGroup,
        {
          film,
          line,
          ep,
          time: !restart && current === index ? position : 0,
          duration: current === index ? entry?.duration || 0 : 0,
        },
        trigger,
      )
    } else actions.watch(mergedGroup, undefined, trigger)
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
            actions.download!(downloadTarget(film, mergedGroup), items, height)
            close()
          }}
        />
      ) : (
        <>
          <div className="film-overview">
            {film.image && (
              <div className="film-art" aria-hidden="true">
                <Artwork film={film} group={mergedGroup} sources={actions.sources} eager landscape />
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
                  {[
                    hasEpisodeGrid && episodes[current].name,
                    !hasEpisodeGrid && entry && entry.duration > 0
                      ? `${clock(position)} / ${clock(entry.duration)}`
                      : clock(position),
                  ]
                    .filter(Boolean)
                    .join(' · ')}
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
              onFavorite={() => actions.favorite(film, mergedGroup)}
              downloadRef={downloadRef}
              onDownload={actions.download && episodes.length ? () => setDownloading(true) : undefined}
            />
            {singleShort && (
              <div className="row mt-3 justify-between gap-3 text-[13px] text-muted" role="status" aria-live="polite">
                <span className="min-w-0">
                  {lookup === 'error'
                    ? lookupError
                    : lookup === 'empty'
                      ? singleCollectionText
                        ? '已查遍其他片源，当前仅收录全剧合集'
                        : '已查遍其他片源，暂未找到更多分集'
                      : lookup === 'found' && singleCollectionText
                        ? '已找到全剧合集（整部合并为单视频）'
                        : singleCollectionText
                          ? '整部合并为单个长视频，暂无分集'
                          : '当前片源仅 1 集，非完整合集'}
                </span>
                {canSearchSources && lookup !== 'empty' && lookup !== 'found' && (
                  <button
                    type="button"
                    className="text-button min-h-8 shrink-0 gap-1.5"
                    disabled={lookup === 'loading'}
                    onClick={searchMoreSources}
                  >
                    {lookup === 'loading' && <LoaderCircle size={13} className="spin" />}
                    {lookup === 'loading' ? '查找中…' : lookup === 'error' ? '重试' : '查找分集'}
                  </button>
                )}
              </div>
            )}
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
