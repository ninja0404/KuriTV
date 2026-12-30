import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { AnimatePresence, useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { ChevronLeft, ChevronRight, Film as FilmIcon, Pause, Play, RefreshCw } from 'lucide-react'
import { type FeaturedPick, groupId, releaseDate, resumeTime } from '@kuritv/core'
import { Empty, Icon } from '../components'
import { Artwork, FilmDialog, WatchActions } from '../films'
import { cn } from '../lib/cn'
import { kuriEase } from '../lib/motion'
import { useFeatured } from './useFeatured'
import type { DiscoveryProps } from './types'

const AUTO_PLAY_MS = 6000
const DRAG_THRESHOLD = 6

function HeroSkeleton({ rotation }: { rotation: boolean }) {
  return (
    <div
      role="status"
      aria-label="正在加载热门影视"
      className="hero-skeleton pointer-events-none absolute inset-0"
    >
      <div className="backdrop bg-surface opacity-60" aria-hidden />
      <div className="hero-copy" aria-hidden>
        <div>
          <div className="skeleton-line w-[4.6em] text-[13px] max-[810px]:hidden" />
          <div className="film-title">
            <div className="hero-heading skeleton-line w-[4.5em] max-w-[90%]" />
          </div>
          <div className="facts gap-[11px] text-[14px]">
            <span className="skeleton-line w-[4.2em]" />
            <span className="skeleton-line w-[5.5em]" />
            <span className="skeleton-line w-[3em]" />
            <span className="skeleton-line w-[5em]" />
          </div>
          <div className="hero-summary">
            <p>
              <span className="skeleton-line" />
              <span className="skeleton-line w-[78%]" />
            </p>
          </div>
        </div>
        <div className="row w-fit">
          <WatchActions skeleton />
          <span className="skeleton-line ml-1.5 w-11 text-[14px] max-[590px]:ml-0" />
        </div>
      </div>
      {rotation && <span className="icon rotation-control" aria-hidden />}
      <div className="hero-rail" aria-hidden>
        <div className="thumbs justify-center overflow-hidden" data-loop="" data-fade="both">
          {Array.from({ length: 9 }, (_, index) => (
            <span key={index} />
          ))}
        </div>
      </div>
    </div>
  )
}

export function Hero({ sources, actions, navigate, covered }: DiscoveryProps & { covered: boolean }) {
  const reducedMotion = useReducedMotion()
  const { picks, loading, error, retry } = useFeatured(sources)
  const [chosen, setChosen] = useState('')
  const [details, setDetails] = useState<{ pick: FeaturedPick; showSummary: boolean }>()
  const [rotationStopped, setRotationStopped] = useState(false)
  const [inView, setInView] = useState(true)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const [dragging, setDragging] = useState(false)
  const [truncated, setTruncated] = useState(false)
  const [pageHidden, setPageHidden] = useState(() =>
    typeof document !== 'undefined' ? document.hidden : false,
  )
  const [edges, setEdges] = useState({ left: false, right: false })

  const heroRef = useRef<HTMLElement>(null)
  const railRef = useRef<HTMLDivElement>(null)
  const summaryRef = useRef<HTMLParagraphElement>(null)
  const thumbRefs = useRef(new Map<string, HTMLButtonElement>())
  const picksRef = useRef(picks)
  picksRef.current = picks

  const pointerFocusRef = useRef(false)
  const switchedRef = useRef(false)
  const prevActiveRef = useRef('')
  const inertiaRef = useRef<number | null>(null)
  const suppressClickRef = useRef(false)
  const suppressTimerRef = useRef<number | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const dragRef = useRef<{
    pointerId: number | null
    startX: number
    startScrollLeft: number
    lastX: number
    lastTime: number
    velocity: number
    dragging: boolean
    captured: boolean
  }>({
    pointerId: null,
    startX: 0,
    startScrollLeft: 0,
    lastX: 0,
    lastTime: 0,
    velocity: 0,
    dragging: false,
    captured: false,
  })

  const active = picks.find(({ group }) => groupId(group[0]) === chosen) ?? picks[0]
  const activeId = active ? groupId(active.group[0]) : ''
  const enabled = sources.some((s) => s.kind === 'cms')

  const stopInertia = useCallback(() => {
    if (inertiaRef.current !== null) {
      cancelAnimationFrame(inertiaRef.current)
      inertiaRef.current = null
    }
  }, [])

  const clearSuppressClick = useCallback(() => {
    suppressClickRef.current = false
    if (suppressTimerRef.current !== null) {
      window.clearTimeout(suppressTimerRef.current)
      suppressTimerRef.current = null
    }
  }, [])

  const measureEdges = useCallback(() => {
    const rail = railRef.current
    if (!rail) return
    const maxScroll = rail.scrollWidth - rail.clientWidth
    const left = maxScroll > 2 && rail.scrollLeft > 2
    const right = maxScroll > 2 && rail.scrollLeft < maxScroll - 2
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }))
  }, [])

  useEffect(() => {
    const onVisibility = () => setPageHidden(document.hidden)
    const releaseHoverAndFocus = () => {
      setHovered(false)
      setFocused(false)
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('blur', releaseHoverAndFocus)
    document.documentElement.addEventListener('mouseleave', releaseHoverAndFocus)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('blur', releaseHoverAndFocus)
      document.documentElement.removeEventListener('mouseleave', releaseHoverAndFocus)
    }
  }, [])

  useEffect(() => {
    return () => {
      stopInertia()
      clearSuppressClick()
      dragCleanupRef.current?.()
    }
  }, [stopInertia, clearSuppressClick])

  useEffect(() => {
    if (details) return
    const el = heroRef.current
    if (!el) return
    if (!el.querySelector('[data-hero-interactive="true"]:hover')) setHovered(false)
    if (!el.contains(document.activeElement)) setFocused(false)
  }, [details])

  const centerPick = useCallback((animate: boolean) => {
    const rail = railRef.current
    const card = rail?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
    if (!rail || !card || !rail.clientWidth || dragRef.current.dragging) return
    stopInertia()
    const cards = Array.from(rail.querySelectorAll('button'))
    const bounds = rail.getBoundingClientRect()
    const center = bounds.left + bounds.width / 2
    const distance = () => {
      const rect = card.getBoundingClientRect()
      return rect.left + rect.width / 2 - center
    }
    const stride = card.offsetWidth + parseFloat(getComputedStyle(rail).columnGap)
    const loop = (cards.length - 2) * stride >= bounds.width
    const start = loop ? (cards.indexOf(card) + Math.ceil(cards.length / 2)) % cards.length : 0
    const smooth = animate && !reducedMotion
    const previous = smooth ? distance() : 0

    // 只调整视觉顺序以保留键盘焦点，重排后从原来的屏幕位置开始移动。
    rail.toggleAttribute('data-loop', loop)
    cards.forEach((item, index) => {
      item.style.order = index < start ? '1' : ''
    })
    const left = rail.scrollLeft + distance()
    if (smooth) rail.scrollLeft = left - previous
    rail.scrollTo({ left, behavior: smooth ? 'smooth' : 'instant' })
    measureEdges()
  }, [measureEdges, reducedMotion, stopInertia])

  useLayoutEffect(() => {
    const previous = prevActiveRef.current
    prevActiveRef.current = activeId
    centerPick(!!previous && previous !== activeId)
  }, [activeId, picks, centerPick])

  useLayoutEffect(() => {
    const rail = railRef.current
    if (!rail) return
    const observer = new ResizeObserver(() => centerPick(false))
    observer.observe(rail, { box: 'border-box' })
    if (rail.firstElementChild) observer.observe(rail.firstElementChild)
    rail.addEventListener('scroll', measureEdges, { passive: true })
    return () => {
      observer.disconnect()
      rail.removeEventListener('scroll', measureEdges)
    }
  }, [centerPick, measureEdges, picks.length])

  const hasMultiple = picks.length > 1
  const paused = !hasMultiple || covered || reducedMotion || rotationStopped || !inView ||
    hovered || dragging || focused || !!details || pageHidden

  useEffect(() => {
    const el = heroRef.current
    if (!el || !hasMultiple) return
    const observer = new IntersectionObserver(([entry]) => setInView(entry.intersectionRatio >= 0.5), {
      threshold: 0.5,
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasMultiple])

  useEffect(() => {
    if (paused || !activeId) return
    const timer = window.setTimeout(() => {
      const currentPicks = picksRef.current
      if (currentPicks.length <= 1) return
      const index = currentPicks.findIndex(({ group }) => groupId(group[0]) === activeId)
      const next = currentPicks[(index + 1) % currentPicks.length]
      if (next) {
        switchedRef.current = true
        setChosen(groupId(next.group[0]))
      }
    }, AUTO_PLAY_MS)
    return () => window.clearTimeout(timer)
  }, [activeId, paused])

  const activeGroup = active?.group
  const fullSummary = activeGroup
    ? activeGroup.reduce((best, item) => {
        const text = item.summary?.trim() ?? ''
        return text.length > best.length ? text : best
      }, '')
    : ''
  const activeCast = activeGroup?.find((item) => item.cast?.trim())?.cast?.trim() ?? ''
  const previewText = fullSummary || activeCast

  useLayoutEffect(() => {
    const el = summaryRef.current
    if (!el || !previewText) {
      setTruncated(false)
      return
    }
    const measure = () => setTruncated(el.scrollHeight > el.clientHeight + 1)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [activeId, previewText])

  const selectPick = useCallback((id: string, keyboard = false) => {
    switchedRef.current = true
    if (!keyboard) setFocused(false)
    if (id === activeId) centerPick(true)
    else setChosen(id)
  }, [activeId, centerPick])

  const scrollRailBy = useCallback(
    (direction: -1 | 1) => {
      const rail = railRef.current
      if (!rail) return
      stopInertia()
      const maxScroll = Math.max(0, rail.scrollWidth - rail.clientWidth)
      const step = Math.max(180, Math.round(rail.clientWidth * 0.72))
      const left = Math.max(0, Math.min(maxScroll, rail.scrollLeft + direction * step))
      rail.scrollTo({ left, behavior: reducedMotion ? 'auto' : 'smooth' })
    },
    [reducedMotion, stopInertia],
  )

  const handleRailPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    if (dragRef.current.pointerId !== null) return
    const rail = railRef.current
    if (!rail) return
    stopInertia()
    clearSuppressClick()
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScrollLeft: rail.scrollLeft,
      lastX: event.clientX,
      lastTime: performance.now(),
      velocity: 0,
      dragging: false,
      captured: false,
    }

    const onMove = (moveEvent: PointerEvent) => {
      const state = dragRef.current
      const el = railRef.current
      if (!el || moveEvent.pointerId !== state.pointerId) return
      const dx = moveEvent.clientX - state.startX
      if (!state.dragging) {
        if (Math.abs(dx) <= DRAG_THRESHOLD) return
        state.dragging = true
        setDragging(true)
        try {
          el.setPointerCapture(moveEvent.pointerId)
          state.captured = true
        } catch {}
        state.lastX = moveEvent.clientX
        state.lastTime = performance.now()
      }
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth)
      el.scrollLeft = Math.max(0, Math.min(maxScroll, state.startScrollLeft - dx))
      const now = performance.now()
      const dt = now - state.lastTime
      if (dt > 0) {
        const instant = (state.lastX - moveEvent.clientX) / dt
        state.velocity = state.velocity * 0.35 + instant * 0.65
        state.lastX = moveEvent.clientX
        state.lastTime = now
      }
    }

    const cleanup = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onEnd)
      window.removeEventListener('pointercancel', onEnd)
      dragCleanupRef.current = null
    }

    const onEnd = (endEvent: PointerEvent) => {
      const state = dragRef.current
      if (endEvent.pointerId !== state.pointerId) return
      cleanup()
      const el = railRef.current
      if (el && state.captured) {
        try {
          el.releasePointerCapture(endEvent.pointerId)
        } catch {}
      }
      const wasDragging = state.dragging
      const velocity = state.velocity
      const stale = performance.now() - state.lastTime > 90
      state.pointerId = null
      state.dragging = false
      state.captured = false

      if (!wasDragging) return
      setDragging(false)
      suppressClickRef.current = true
      suppressTimerRef.current = window.setTimeout(() => {
        suppressClickRef.current = false
        suppressTimerRef.current = null
      }, 250)

      if (endEvent.type === 'pointerup' && !reducedMotion && !stale && Math.abs(velocity) > 0.08) {
        let currentVelocity = Math.max(-3.2, Math.min(3.2, velocity))
        let prev = performance.now()
        const step = (now: number) => {
          const target = railRef.current
          if (!target) {
            inertiaRef.current = null
            return
          }
          const dt = Math.min(40, Math.max(1, now - prev))
          prev = now
          const maxScroll = Math.max(0, target.scrollWidth - target.clientWidth)
          const next = target.scrollLeft + currentVelocity * dt
          if (next <= 0 || next >= maxScroll) {
            target.scrollLeft = Math.max(0, Math.min(maxScroll, next))
            inertiaRef.current = null
            return
          }
          target.scrollLeft = next
          currentVelocity *= Math.exp(-dt / 260)
          if (Math.abs(currentVelocity) < 0.03) {
            inertiaRef.current = null
            return
          }
          inertiaRef.current = requestAnimationFrame(step)
        }
        inertiaRef.current = requestAnimationFrame(step)
      }
    }

    dragCleanupRef.current = cleanup
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onEnd)
    window.addEventListener('pointercancel', onEnd)
  }

  const handleThumbKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || picks.length <= 1) return
    const currentIndex = picks.findIndex(
      ({ group }) => thumbRefs.current.get(groupId(group[0])) === event.target,
    )
    if (currentIndex < 0) return
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % picks.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + picks.length) % picks.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = picks.length - 1
    if (nextIndex < 0) return
    event.preventDefault()
    const nextId = groupId(picks[nextIndex].group[0])
    selectPick(nextId, true)
    thumbRefs.current.get(nextId)?.focus({ preventScroll: true })
  }

  if (!active)
    return (
      <section className="hero" aria-label="精选推荐" aria-busy={loading}>
        {loading ? (
          <HeroSkeleton rotation={!reducedMotion} />
        ) : (
          <Empty icon={FilmIcon}>
            {enabled ? error || '当前片源没有匹配的热门影视' : '启用点播片源后即可查看热门影视'}
            <div className="row">
              {enabled ? (
                <button className="secondary" onClick={retry}>
                  重新加载
                </button>
              ) : (
                <button className="secondary" onClick={() => navigate('片源管理')}>
                  片源管理
                </button>
              )}
            </div>
          </Empty>
        )}
      </section>
    )

  const { group, kind, rate } = active
  const film = group[0]
  const cover = group.find((item) => item.backdrop) ?? group.find((item) => item.image)
  const entry = actions.progress(film)
  const dateText = releaseDate(film, group) ?? film.year
  const fadeState =
    edges.left && edges.right ? 'both' : edges.left ? 'left' : edges.right ? 'right' : 'none'

  return (
    <>
      <section
        ref={heroRef}
        className="hero"
        aria-label="精选推荐"
        onPointerDownCapture={(event) => {
          if (event.currentTarget.contains(event.target as Node)) pointerFocusRef.current = true
        }}
        onKeyDownCapture={(event) => {
          if (event.currentTarget.contains(event.target as Node)) pointerFocusRef.current = false
        }}
        onFocusCapture={(event) => {
          if (!event.currentTarget.contains(event.target as Node)) return
          if (!pointerFocusRef.current && event.target.matches(':focus-visible')) setFocused(true)
          pointerFocusRef.current = false
        }}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false)
        }}
      >
      {error && (
        <button
          className="featured-retry text-button absolute right-[var(--gutter)] bottom-2.5 z-[2] text-[12px]"
          onClick={retry}
          data-tip={error}
        >
          <RefreshCw size={14} />
          重试
        </button>
      )}
      <AnimatePresence initial={false} mode="sync">
        {cover && (
          <motion.div
            className="backdrop"
            key={cover.backdrop ?? cover.image}
            aria-hidden
            onLoadCapture={(event) => {
              const image = event.target
              if (!(image instanceof HTMLImageElement)) return
              const portrait = image.naturalHeight > image.naturalWidth
              event.currentTarget.dataset.shape = portrait ? 'portrait' : 'wide'
              if (portrait) event.currentTarget.style.setProperty('--poster', 'url("' + image.currentSrc + '")')
            }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reducedMotion ? 0 : 0.32, ease: kuriEase }}
          >
            <Artwork film={cover} group={group} sources={sources} eager landscape />
          </motion.div>
        )}
      </AnimatePresence>
      <div className="hero-copy">
        <motion.div
          key={activeId}
          initial={switchedRef.current && !reducedMotion ? { opacity: 0, y: 8 } : false}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.26, ease: kuriEase }}
        >
          <div className="eyebrow text-[13px] font-semibold tracking-[0.16em] text-selected-text max-[810px]:hidden">
            {kind === 'tv' ? '热门剧集' : '热门电影'}
          </div>
          <div className="film-title">
            <h1 className="hero-heading">{film.title}</h1>
          </div>
          <div className="facts gap-[11px] text-[14px] tabular-nums text-white/85">
            <strong className="whitespace-nowrap font-semibold text-white">豆瓣 {rate.toFixed(1)}</strong>
            <i className="size-[3px] flex-none rounded-full bg-[#cdcdd5a8]" />
            <span className="truncate">
              {[dateText, film.genre, film.note].filter(Boolean).join('  ·  ')}
            </span>
          </div>
          <div
            className={cn('hero-summary', truncated && 'interactive')}
            data-hero-interactive="true"
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
          >
            <p ref={summaryRef}>{previewText}</p>
            {truncated && (
              <button
                type="button"
                className="hero-summary-more"
                aria-label="展开完整简介"
                onClick={(event) => {
                  if (event.detail > 0) {
                    event.currentTarget.blur()
                    setFocused(false)
                  }
                  setDetails({ pick: active, showSummary: true })
                }}
              >
                <span>更多</span>
              </button>
            )}
          </div>
        </motion.div>
        <div
          className="row w-fit"
          data-hero-interactive="true"
          onMouseEnter={() => setHovered(true)}
          onMouseLeave={() => setHovered(false)}
        >
          <WatchActions
            prominent
            resume={!!resumeTime(entry)}
            liked={actions.liked(film)}
            onWatch={() => actions.watch(group)}
            onFavorite={() => actions.favorite(film, group)}
          />
          <button
            className="text-button ml-1.5 h-10 gap-0.5 text-[#dfdfe5] hover:text-selected-text max-[590px]:ml-0"
            onClick={(event) => {
              if (event.detail > 0) {
                event.currentTarget.blur()
                setFocused(false)
              }
              setDetails({ pick: active, showSummary: false })
            }}
          >
            {kind === 'tv' ? '选集' : '详情'}
            <ChevronRight size={16} />
          </button>
        </div>
      </div>
      {hasMultiple && !reducedMotion && (
        <Icon
          className="rotation-control"
          label={rotationStopped ? '继续轮播' : '暂停轮播'}
          icon={rotationStopped ? Play : Pause}
          size={15}
          onClick={() => {
            setRotationStopped((stopped) => !stopped)
            setFocused(false)
          }}
        />
      )}
      <div
        className="hero-rail group/rail"
        data-hero-interactive="true"
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
      >
        {edges.left && (
          <button
            type="button"
            className="hero-rail-nav left-1 opacity-0 group-hover/rail:opacity-100 focus-visible:opacity-100 max-[810px]:hidden"
            aria-label="向左浏览推荐"
            onClick={(event) => {
              if (event.detail > 0) {
                event.currentTarget.blur()
                setFocused(false)
              }
              scrollRailBy(-1)
            }}
          >
            <ChevronLeft size={18} />
          </button>
        )}
        <div
          ref={railRef}
          className={cn(
            'thumbs select-none',
            dragging ? 'cursor-grabbing' : 'cursor-grab',
          )}
          role="group"
          aria-label="切换推荐"
          data-fade={fadeState}
          data-dragging={dragging ? 'true' : undefined}
          draggable={false}
          onDragStart={(event) => event.preventDefault()}
          onPointerDown={handleRailPointerDown}
          onClickCapture={(event) => {
            if (!suppressClickRef.current) return
            event.preventDefault()
            event.stopPropagation()
            clearSuppressClick()
          }}
          onKeyDown={handleThumbKeyDown}
        >
          {picks.map((pick) => {
            const item = pick.group[0]
            const artworkFilm = pick.group.find((candidate) => candidate.image) ?? item
            const id = groupId(item)
            const isActive = pick === active
            return (
              <button
                key={id}
                ref={(node) => {
                  if (node) thumbRefs.current.set(id, node)
                  else thumbRefs.current.delete(id)
                }}
                type="button"
                draggable={false}
                onDragStart={(event) => event.preventDefault()}
                aria-label={'推荐 ' + item.title}
                aria-pressed={isActive}
                onClick={(event) => {
                  const keyboard = event.detail === 0
                  if (!keyboard) event.currentTarget.blur()
                  selectPick(id, keyboard)
                }}
              >
                <Artwork film={artworkFilm} group={pick.group} sources={sources} eager />
                <span className="thumb-title">{item.title}</span>
                {isActive && hasMultiple && !reducedMotion && (
                  <i className="thumb-progress" aria-hidden="true">
                    {!paused && <em key={activeId} />}
                  </i>
                )}
              </button>
            )
          })}
        </div>
        {edges.right && (
          <button
            type="button"
            className="hero-rail-nav right-1 opacity-0 group-hover/rail:opacity-100 focus-visible:opacity-100 max-[810px]:hidden"
            aria-label="向右浏览推荐"
            onClick={(event) => {
              if (event.detail > 0) {
                event.currentTarget.blur()
                setFocused(false)
              }
              scrollRailBy(1)
            }}
          >
            <ChevronRight size={18} />
          </button>
        )}
      </div>
      </section>
      {details && (
        <FilmDialog
          actions={actions}
          group={details.pick.group}
          entry={actions.progress(details.pick.group[0])}
          rate={details.pick.rate}
          showSummary={details.showSummary}
          close={() => setDetails(undefined)}
        />
      )}
    </>
  )
}
