import { memo, useState } from 'react'
import { Heart, Info, Play, X } from 'lucide-react'
import {
  clock,
  finished,
  isCollection,
  isShortDrama,
  releaseDate,
  resumeTime,
  type Entry,
  type Film,
} from '@kuritv/core'
import { Icon } from '../components'
import { cn } from '../lib/cn'
import { Artwork } from './Artwork'
import type { Browse } from './browse'
import { dramaFormat, hasEpisodes } from './episodes'
import { FilmDialog } from './FilmDialog'

export const Card = memo(function Card({
  group,
  actions,
  station = false,
  personal = false,
  entry: saved,
  remove,
  onInspect,
}: {
  group: Film[]
  actions: Browse
  station?: boolean
  personal?: boolean
  entry?: Entry
  remove?: () => void
  onInspect?: () => void
}) {
  const film = group[0]
  const entry = saved ?? (station ? undefined : actions.progress(film))
  const [info, setInfo] = useState(false)
  const short = group.some(isShortDrama)
  const date = releaseDate(film, group)
  const tags =
    short &&
    film.tags
      ?.split(/[,，、/ ]+/)
      .filter((tag) => tag && tag !== film.genre)
      .slice(0, date ? 1 : 2)
      .join(' · ')
  const episodes = entry?.film.lines[entry.line]?.episodes
  const episode = entry && episodes && episodes.length > 1 ? episodes[entry.ep]?.name : ''
  const subtitle = personal
    ? [film.year || date, film.genre, !entry && film.note]
    : date
      ? [date, episode || tags || film.genre]
      : [episode, tags || film.year, !tags && film.genre]
  const multiple = group.find(hasEpisodes)
  const collection = !multiple
    ? group.find((item) => item.lines.some((line) => isCollection(item, line)))
    : undefined
  const liked = actions.liked(film)
  const t = resumeTime(entry)
  const progress = entry && entry.duration > 0 ? Math.min(100, (entry.time / entry.duration) * 100) : 0
  const badge = short ? dramaFormat(multiple ?? collection ?? film) : film.note
  const watched = entry
    ? finished(entry)
      ? '已看完'
      : entry.duration > 0
        ? `${clock(t || entry.time)} / ${clock(entry.duration)}`
        : clock(t || entry.time)
    : ''
  const note = personal ? '' : entry ? watched : badge
  return (
    <article className={cn('card group relative min-w-0 snap-start scroll-ml-1', short && 'short-drama')}>
      <button
        className="face w-full text-left whitespace-normal"
        aria-label={'播放 ' + film.title}
        aria-description={t ? ['继续观看', episode, clock(t)].filter(Boolean).join(' · ') : undefined}
        onClick={() => actions.watch(group, entry)}
      >
        {!station && (
          <div className="cover">
            <Artwork film={film} group={group} sources={actions.sources} />
            {note && (
              <span className="badge absolute right-2 bottom-2 max-w-[90%] truncate rounded-[5px] bg-[#0b0b0ed9] px-1.5 py-0.5 text-[11px] leading-normal tabular-nums text-white">
                {note}
              </span>
            )}
            <div className="hover-play pointer-events-none absolute top-1/2 left-1/2 grid size-11 -translate-1/2 place-items-center rounded-full bg-black/55 text-white opacity-0 transition-opacity duration-150">
              <Play size={21} fill="currentColor" />
            </div>
            {progress > 0 && progress < 100 && (
              <div className="track absolute bottom-0 left-0 h-1 w-full bg-black/45">
                <b
                  className="absolute bottom-0 left-0 h-1 bg-accent"
                  style={{ width: Math.max(progress, 2) + '%' }}
                />
              </div>
            )}
          </div>
        )}
        <span
          className="card-name relative block"
          onPointerEnter={(e) => {
            const name = e.currentTarget.firstElementChild!
            if (name.scrollWidth > name.clientWidth || name.scrollHeight > name.clientHeight + 1)
              e.currentTarget.dataset.tip = film.title
            else delete e.currentTarget.dataset.tip
          }}
        >
          <strong
            className={cn(
              'text-[16px] max-[590px]:text-[15px]',
              station ? 'mt-0 mr-[26px] mb-2.5 font-semibold' : 'font-medium',
            )}
          >
            {film.title}
          </strong>
        </span>
        <span className="sub">
          {station && (
            <Play
              size={13}
              fill="currentColor"
              aria-hidden
              className="text-[#9799a2] transition-colors duration-150"
            />
          )}
          {subtitle.filter(Boolean).join(' · ')}
        </span>
        {personal && (
          <span className="personal-play">
            <Play size={13} fill="currentColor" />
            <span className="truncate">
              {[
                t ? '继续观看' : entry && finished(entry) ? '重新播放' : '立即播放',
                episode,
                t ? clock(t) : '',
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          </span>
        )}
      </button>
      {!['m3u', 'file', 'link'].includes(film.source.kind) && (
        <button
          className={cn(
            personal
              ? 'card-info pick'
              : [
                  'card-info absolute top-[9px] left-[9px] text-white hover:bg-accent hover:text-[#20140a]',
                  multiple
                    ? 'pick h-7 w-auto rounded-[6px] bg-black/65 px-2.5 text-[12px] opacity-100'
                    : 'size-[30px] rounded-full bg-black/60 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100',
                ],
          )}
          aria-label={(multiple ? '选集 ' : '详情 ') + film.title}
          onClick={onInspect ?? (() => setInfo(true))}
        >
          {multiple ? '选集' : <Info size={16} />}
        </button>
      )}
      {info && <FilmDialog group={group} actions={actions} entry={entry} close={() => setInfo(false)} />}
      <Icon
        className={cn(
          'card-action',
          personal ? liked && !remove && 'liked' : 'absolute size-[30px]',
          !personal &&
            (station
              ? 'top-[15px] right-3 bg-transparent text-muted opacity-100 hover:bg-light hover:text-accent aria-pressed:text-accent'
              : liked && !remove
                ? 'liked top-[9px] right-[9px] bg-black/60 text-accent opacity-100 hover:not-disabled:bg-accent hover:not-disabled:text-[#20140a]'
                : 'top-[9px] right-[9px] bg-black/60 opacity-0 group-focus-within:opacity-100 group-hover:opacity-100 hover:not-disabled:bg-black/75 hover:not-disabled:text-accent'),
        )}
        label={remove ? '移除' : liked ? '取消收藏' : '收藏'}
        icon={remove ? X : Heart}
        tooltip={personal || !!remove}
        aria-pressed={remove ? undefined : liked}
        size={16}
        onClick={remove || (() => actions.favorite(film, group))}
      />
    </article>
  )
})
