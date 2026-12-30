import { useEffect, useMemo, useRef, useState } from 'react'
import { categoriesFor, channelRequests, resumeTime, variants, type Entry } from '@kuritv/core'
import { Shelf } from '../films'
import { CatalogSkeleton } from './CatalogSkeleton'
import { Hero } from './Hero'
import type { DiscoveryProps } from './types'
import { useResults } from './useResults'

function ShelfSkeleton({ title }: { title: string }) {
  return (
    <div className="shelf">
      <div className="section-head min-h-9">
        <h2>{title}</h2>
      </div>
      <CatalogSkeleton shelf />
    </div>
  )
}

function ChannelPreview(props: DiscoveryProps & { title: string }) {
  const host = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([r]) => {
        if (r.isIntersecting) {
          setVisible(true)
          observer.disconnect()
        }
      },
      { rootMargin: '100px' },
    )
    observer.observe(host.current!)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={host}>
      {visible ? <ChannelRow {...props} /> : <ShelfSkeleton title={props.title} />}
    </div>
  )
}

function ChannelRow({ sources, navigate, actions, title }: DiscoveryProps & { title: string }) {
  const category = categoriesFor(title)[0]
  const cms = useMemo(() => channelRequests(title, sources, category).slice(0, 3), [sources, category, title])
  const { batches, groups: results, done, retry } = useResults(cms, '')
  const groups = results.map((group) => group.members)
  if (groups.length)
    return <Shelf title={title} groups={groups} actions={actions} more={() => navigate(title)} />
  if (!cms.length) return null
  if (!done) return <ShelfSkeleton title={title} />
  if (batches.every((b) => !b.error)) return null
  return (
    <div className="notice my-4 flex gap-[18px] text-[14px] text-[#e2bc9f]">
      <span className="text-white">{title}</span>
      暂时无法获取片单
      <button onClick={() => retry()}>重试</button>
    </div>
  )
}

export function Home({ history, covered, ...props }: DiscoveryProps & { history: Entry[]; covered: boolean }) {
  const recent = history.filter((e) => resumeTime(e) > 0 && e.film.source.kind !== 'm3u').slice(0, 10)
  return (
    <>
      <Hero {...props} covered={covered} />
      <div className="content home">
        {recent.length > 0 && (
          <Shelf
            title="继续观看"
            entries={recent}
            groups={recent.map((r) => variants(r.film))}
            actions={props.actions}
            more={() => props.navigate('观看历史')}
          />
        )}
        <ChannelPreview {...props} title="电视剧" />
        <ChannelPreview {...props} title="电影" />
      </div>
    </>
  )
}
