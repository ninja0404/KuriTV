import { useEffect, useRef, useState, type Ref } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Clapperboard } from 'lucide-react'
import { sameWork, validDoubanId, type Film, type Source } from '@kuritv/core'
import { useRuntime } from '../runtime'
import { posterQuery } from '../storage/query'

const posterCallbacks = new WeakMap<Element, () => void>()
let sharedPosterObserver: IntersectionObserver | null = null

function observePoster(element: Element, onVisible: () => void) {
  if (!sharedPosterObserver) {
    sharedPosterObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          const callback = posterCallbacks.get(entry.target)
          posterCallbacks.delete(entry.target)
          sharedPosterObserver?.unobserve(entry.target)
          callback?.()
        }
      },
      { rootMargin: '80px' },
    )
  }
  posterCallbacks.set(element, onVisible)
  sharedPosterObserver.observe(element)
  return () => {
    posterCallbacks.delete(element)
    sharedPosterObserver?.unobserve(element)
  }
}

function LoadingPoster({ host }: { host?: Ref<HTMLDivElement> }) {
  return <div className="skeleton-poster size-full" ref={host} />
}

function MissingPoster({ title }: { title: string }) {
  return (
    <div className="fallback flex h-full flex-col items-center justify-center gap-4 bg-[linear-gradient(151deg,#473834,#242329_70%)] p-[12%] text-center text-[#e2dcd7]">
      <Clapperboard />
      <b className="line-clamp-4 overflow-hidden">{title}</b>
    </div>
  )
}

function PosterLookup({
  film,
  source,
  failed,
  landscape,
}: {
  film: Film
  source: Source
  failed: string[]
  landscape: boolean
}) {
  const client = useRuntime()
  const { data, isPending } = useQuery(posterQuery(client, source, film.title))
  if (isPending) return <LoadingPoster />
  const poster = data?.find(
    (item) =>
      item.image &&
      !failed.includes(item.image) &&
      validDoubanId(item.douban) === validDoubanId(film.douban) &&
      sameWork(film, item),
  )
  if (!poster) return landscape ? null : <MissingPoster title={film.title} />
  return <Artwork film={{ ...film, image: poster.image, backdrop: undefined }} eager landscape={landscape} />
}

export function Artwork({
  film,
  group = [],
  sources = [],
  eager = false,
  landscape = false,
}: {
  film: Film
  group?: Film[]
  sources?: Source[]
  eager?: boolean
  landscape?: boolean
}) {
  const { media } = useRuntime()
  const [ready, setReady] = useState(eager)
  const host = useRef<HTMLDivElement>(null)
  const [failed, setFailed] = useState<string[]>([])
  const films = [film, ...group]
  const available = (url?: string) => url && !url.startsWith('/') && !failed.includes(url)
  const image =
    (landscape && films.find((f) => available(f.backdrop))?.backdrop) ||
    films.find((f) => available(f.image))?.image
  useEffect(() => {
    const el = host.current
    if (!image || !el || ready) return
    return observePoster(el, () => setReady(true))
  }, [ready, image])
  if (!image) {
    if (film.source.kind === 'cms' && validDoubanId(film.douban) && failed.includes(film.image)) {
      const source = sources.find((s) => s.kind === 'cms' && !films.some((f) => f.source.url === s.url))
      if (source) return <PosterLookup film={film} source={source} failed={failed} landscape={landscape} />
    }
    return landscape ? null : <MissingPoster title={film.title} />
  }
  return !ready ? (
    <LoadingPoster host={host} />
  ) : (
    <img
      key={image}
      className={landscape ? undefined : 'poster'}
      decoding="async"
      alt=""
      src={media(image, true)}
      loading={eager ? 'eager' : 'lazy'}
      onLoad={(event) => {
        event.currentTarget.dataset.loaded = ''
      }}
      onError={() => setFailed((previous) => [...previous, image])}
    />
  )
}
