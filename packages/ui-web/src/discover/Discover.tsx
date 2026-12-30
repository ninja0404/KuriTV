import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { ArrowUp, ChevronDown, Film as FilmIcon, LoaderCircle, RotateCcw, SearchX, X } from 'lucide-react'
import {
  CATALOG_SORT_OPTIONS,
  REGION_OPTIONS,
  SEARCH_SORT_OPTIONS,
  SEARCH_TABS,
  catalogOrder,
  channelFilms,
  channelMatches,
  channelRequests,
  dramaSources,
  facetsFor,
  groupRating,
  latestUpdatedTime,
  liveGroups,
  matchesPrimaryCategory,
  matchesSearchRegion,
  matchesSearchTab,
  matchesSearchYear,
  primaryFacetFor,
  yearBands,
  type CatalogGroup,
  type SearchSortOption,
  type SearchTab,
} from '@kuritv/core'
import { moveButtonFocus, Choices, Empty, FilterField, Select } from '../components'
import { Card, FilmDialog, type Browse } from '../films'
import { cn } from '../lib/cn'
import { CatalogSkeleton } from './CatalogSkeleton'
import { FilterRow } from './FilterRow'
import type { ChannelFilters, DiscoveryProps } from './types'
import { useAutoLoad } from './useAutoLoad'
import { useResults } from './useResults'
import { useSourceTaxonomies } from './useSourceTaxonomies'

type DiscoverProps = DiscoveryProps & {
  page: string
  query: string
  onSearch?: () => void
  filters?: ChannelFilters
  onFilter?: (next: ChannelFilters) => void
}

const defaultFilters: ChannelFilters = { selected: '', criteria: {}, sort: '综合', collapsed: false }

const LIVE_VIRTUAL_THRESHOLD = 80
const CATALOG_VIRTUAL_THRESHOLD = 120
const MIN_FILTERED_ITEMS = 18
const MAX_AUTO_BACKFILL_PAGES = 10
const MAX_EMPTY_BACKFILL_STREAK = 4
const BETTER_SCORE_MARGIN = 80

function VirtualGrid({
  items,
  live,
  actions,
  onInspect,
}: {
  items: CatalogGroup[]
  live: boolean
  actions: Browse
  onInspect: (item: CatalogGroup) => void
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ columns: live ? 4 : 6, width: 1200, offsetTop: 0 })

  useLayoutEffect(() => {
    const el = hostRef.current
    if (!el) return
    const measure = () => {
      const width = el.clientWidth || 1200
      const columns = live
        ? Math.max(1, Math.floor((width + 14) / (222 + 14)))
        : Math.max(1, Number(getComputedStyle(el).getPropertyValue('--columns')) || 6)
      const scroller = el.closest<HTMLElement>('.scroll')
      const offsetTop = scroller
        ? Math.max(
            0,
            el.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
          )
        : 0
      setLayout((prev) =>
        prev.columns === columns &&
        Math.abs(prev.width - width) < 2 &&
        Math.abs(prev.offsetTop - offsetTop) < 2
          ? prev
          : { columns, width, offsetTop },
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    if (el.parentElement) observer.observe(el.parentElement)
    return () => observer.disconnect()
  }, [live])

  const rowCount = Math.ceil(items.length / layout.columns)
  const rowGap = live ? 14 : 26
  const estimateRowHeight = () => {
    if (live) return 96
    const cardWidth = Math.max(100, (layout.width - (layout.columns - 1) * 16) / layout.columns)
    return Math.round(cardWidth / 0.71 + 56)
  }

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => hostRef.current?.closest('.scroll') ?? null,
    estimateSize: estimateRowHeight,
    overscan: 3,
    scrollMargin: layout.offsetTop,
    gap: rowGap,
  })

  return (
    <div ref={hostRef} data-virtual-grid onKeyDown={moveButtonFocus} className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
      {virtualizer.getVirtualItems().map((virtualRow) => {
        const startIndex = virtualRow.index * layout.columns
        const rowItems = items.slice(startIndex, startIndex + layout.columns)
        return (
          <div
            key={virtualRow.key}
            data-index={virtualRow.index}
            ref={virtualizer.measureElement}
            className={cn('grid card-grid absolute top-0 left-0 w-full', live && 'live')}
            style={{
              transform: `translateY(${virtualRow.start - virtualizer.options.scrollMargin}px)`,
            }}
          >
            {rowItems.map((cg) => (
              <Card
                key={cg.id}
                station={live}
                actions={actions}
                group={cg.members}
                onInspect={() => onInspect(cg)}
              />
            ))}
          </div>
        )
      })}
    </div>
  )
}

export function Discover({
  sources,
  actions,
  page,
  query,
  onSearch,
  filters = defaultFilters,
  onFilter,
  children,
  navigate,
}: DiscoverProps & { children?: ReactNode }) {
  const live = page === '直播'
  const search = page === '搜索'
  const primaryFacet = useMemo(() => (live || search ? null : primaryFacetFor(page)), [page, live, search])
  const options = useMemo<readonly string[]>(() => {
    if (live) return liveGroups
    return primaryFacet?.options ?? []
  }, [live, primaryFacet])
  const { selected, criteria, sort, collapsed } = filters
  const filterToggle = useRef<HTMLButtonElement>(null)
  const category = options.includes(selected) ? selected : (options[0] ?? '')
  const [channelFilter, setChannelFilter] = useState('')
  const [searchTab, setSearchTab] = useState<SearchTab>('全部')
  const [searchSort, setSearchSort] = useState<SearchSortOption>('综合相关')
  const [searchRegion, setSearchRegion] = useState('全部')
  const [searchYear, setSearchYear] = useState('全部')
  const [visibleCount, setVisibleCount] = useState(60)
  const [inspected, setInspected] = useState<CatalogGroup>()
  const sectionRef = useRef<HTMLElement>(null)

  const requestCategory = live ? '' : page === '纪录片' ? '纪录片' : category

  const probeUrls = useMemo(() => {
    if (live || search) return []
    const cms = sources.filter((s) => s.kind === 'cms')
    const urls: string[] = []
    const seen = new Set<string>()
    for (const s of cms) {
      if (!s.categories && !seen.has(s.url)) {
        seen.add(s.url)
        urls.push(s.url)
      }
    }
    if (requestCategory && requestCategory !== '全部') {
      const directBuiltins = cms.filter(
        (s) => (s.categories?.[requestCategory as keyof NonNullable<typeof s.categories>] ?? 0) > 0,
      )
      if (directBuiltins.length < 2) {
        let added = 0
        for (const s of cms) {
          if (seen.has(s.url)) continue
          if ((s.categories?.[requestCategory as keyof NonNullable<typeof s.categories>] ?? 0) > 0) continue
          seen.add(s.url)
          urls.push(s.url)
          added++
          if (added >= 3) break
        }
      }
    }
    return urls
  }, [live, search, sources, requestCategory])

  const { taxonomies, probing } = useSourceTaxonomies(probeUrls)

  const active = useMemo(
    () => (probing ? [] : channelRequests(page, sources, requestCategory, taxonomies)),
    [probing, sources, page, requestCategory, taxonomies],
  )
  const hasFallbackBatch = useMemo(() => active.some((req) => req.fallbackParent), [active])
  const searchOnly =
    !live &&
    !search &&
    !probing &&
    !active.length &&
    sources.some((source) => source.kind === 'cms' && !source.categories)

  const {
    batches,
    groups: resultGroups,
    done,
    pageFailed,
    more,
    retry,
  } = useResults(active, search ? query : '', search ? 'search' : 'browse')

  const baseGroups = useMemo<CatalogGroup[]>(() => {
    if (search) return resultGroups
    if (live) {
      return resultGroups
        .slice()
        .sort((a, b) => liveGroups.indexOf(a.members[0].genre) - liveGroups.indexOf(b.members[0].genre))
    }

    let items = resultGroups
    if (hasFallbackBatch && requestCategory && requestCategory !== '全部') {
      const direct = new Set(active.filter((row) => !row.fallbackParent).map((row) => row.source.url))
      items = items.filter(
        (cg) =>
          cg.members.some((film) => direct.has(film.source.url)) ||
          matchesPrimaryCategory(page, cg.members, requestCategory, cg.canonical),
      )
    }

    if (page === '短剧') {
      items = items.filter((cg) => channelFilms('短剧', cg.members).length > 0)
    }
    return items
  }, [search, resultGroups, live, hasFallbackBatch, page, active, requestCategory])

  const facets = useMemo(() => (live || search ? [] : facetsFor(page)), [page, live, search])
  const searchYearList = useMemo(() => yearBands().map((b) => b.label), [])
  const searchRegionOptions = useMemo(
    () => [
      { value: '全部', label: '全部地区' },
      ...REGION_OPTIONS.map((region) => ({ value: region, label: region })),
    ],
    [],
  )
  const searchYearOptions = useMemo(
    () => [
      { value: '全部', label: '全部年份' },
      ...searchYearList.map((band) => ({ value: band, label: band })),
    ],
    [searchYearList],
  )

  const searchRegionAndYearFiltered = useMemo(() => {
    if (!search) return baseGroups
    return baseGroups.filter(
      (cg) =>
        matchesSearchRegion(cg.members, searchRegion, cg.canonical) &&
        matchesSearchYear(cg.members, searchYear, cg.canonical),
    )
  }, [search, baseGroups, searchRegion, searchYear])

  const tabCounts = useMemo(() => {
    const counts = new Map<SearchTab, number>()
    for (const tab of SEARCH_TABS) counts.set(tab, 0)
    if (!search) return counts
    counts.set('全部', searchRegionAndYearFiltered.length)
    for (const cg of searchRegionAndYearFiltered) {
      for (const tab of SEARCH_TABS) {
        if (tab === '全部') continue
        if (matchesSearchTab(tab, cg.members, cg.canonical)) counts.set(tab, (counts.get(tab) ?? 0) + 1)
      }
    }
    return counts
  }, [search, searchRegionAndYearFiltered])

  const visibleSearchTabs = useMemo(() => {
    if (!search) return [] as SearchTab[]
    return SEARCH_TABS.filter((tab) => tab === '全部' || tab === searchTab || (tabCounts.get(tab) ?? 0) > 0)
  }, [search, searchTab, tabCounts])

  const orderedCatalogGroups = useMemo<CatalogGroup[]>(() => {
    if (live) {
      return baseGroups.filter(
        (cg) =>
          (category === '全部' || cg.members[0].genre === category) &&
          (!channelFilter || channelMatches(cg.members[0].title, channelFilter)),
      )
    }
    if (search) {
      const tabbed = searchRegionAndYearFiltered.filter((cg) =>
        matchesSearchTab(searchTab, cg.members, cg.canonical),
      )
      if (searchSort === '最新上线') {
        const times = new Map(tabbed.map((cg) => [cg.id, latestUpdatedTime(cg.members)]))
        return tabbed.slice().sort((a, b) => (times.get(b.id) ?? 0) - (times.get(a.id) ?? 0))
      }
      if (searchSort === '高分好评') {
        const ratings = new Map(tabbed.map((cg) => [cg.id, groupRating(cg.members, cg)]))
        return tabbed.slice().sort((a, b) => (ratings.get(b.id) ?? 0) - (ratings.get(a.id) ?? 0))
      }
      return tabbed
    }
    const activeFacets = facets.filter(({ label }) => criteria[label])
    const matched = baseGroups.filter((cg) =>
      activeFacets.every((f) => f.matches(cg.members, criteria[f.label], cg.canonical)),
    )
    const narrowed =
      page === '短剧' && criteria['形态']
        ? matched.flatMap((cg) => {
            const members = dramaSources(cg.members, criteria['形态'])
            return members.length ? [{ ...cg, members }] : []
          })
        : matched
    if (sort === '综合') return narrowed
    const order = catalogOrder(
      narrowed.map((cg) => cg.members),
      narrowed,
    )
    return narrowed.slice().sort((a, b) => order.compare(a.members, b.members, sort))
  }, [
    live,
    search,
    baseGroups,
    category,
    channelFilter,
    searchRegionAndYearFiltered,
    searchTab,
    searchSort,
    facets,
    criteria,
    page,
    sort,
  ])

  const freezeKey = search
    ? JSON.stringify([query, searchTab, searchSort, searchRegion, searchYear])
    : JSON.stringify([page, category, criteria, sort, channelFilter])
  const keepOrder = search ? searchSort === '综合相关' : live || sort !== '综合'
  const [freezeState, setFreezeState] = useState<{
    key: string
    order: string[] | null
    pendingBetter: string[]
  }>({ key: freezeKey, order: null, pendingBetter: [] })

  useLayoutEffect(() => {
    if (!keepOrder || !orderedCatalogGroups.length) {
      setFreezeState((prev) => (prev.order ? { key: freezeKey, order: null, pendingBetter: [] } : prev))
      return
    }
    setFreezeState((prev) => {
      if (prev.key !== freezeKey || !prev.order) {
        return { key: freezeKey, order: orderedCatalogGroups.map((g) => g.id), pendingBetter: [] }
      }
      const existingSet = new Set(prev.order)
      const incomingById = new Map(orderedCatalogGroups.map((g) => [g.id, g]))
      const nextOrder = prev.order.filter((id) => incomingById.has(id))
      const headCount = Math.min(nextOrder.length, 6)
      const headScores = nextOrder.slice(0, headCount).map((id) => incomingById.get(id)?.score ?? 0)
      const headThreshold = headScores.length ? Math.min(...headScores) : Infinity

      const nextPending = new Set(prev.pendingBetter.filter((id) => incomingById.has(id)))
      let changed = nextOrder.length !== prev.order.length || nextPending.size !== prev.pendingBetter.length

      orderedCatalogGroups.forEach((cg, rankIndex) => {
        if (existingSet.has(cg.id)) return
        const significantlyBetter =
          search &&
          nextOrder.length > 0 &&
          rankIndex < Math.min(nextOrder.length, 12) &&
          cg.score >= headThreshold + BETTER_SCORE_MARGIN
        if (significantlyBetter) nextPending.add(cg.id)
        nextOrder.push(cg.id)
        existingSet.add(cg.id)
        changed = true
      })

      if (!changed) return prev
      return { key: freezeKey, order: nextOrder, pendingBetter: [...nextPending] }
    })
  }, [keepOrder, search, freezeKey, orderedCatalogGroups])

  const displayGroups = useMemo(() => {
    if (!keepOrder) return orderedCatalogGroups
    if (freezeState.key !== freezeKey || !freezeState.order) return orderedCatalogGroups
    const byId = new Map(orderedCatalogGroups.map((g) => [g.id, g]))
    const ordered: CatalogGroup[] = []
    const seen = new Set<string>()
    for (const id of freezeState.order) {
      const item = byId.get(id)
      if (item && !seen.has(id)) {
        seen.add(id)
        ordered.push(item)
      }
    }
    for (const item of orderedCatalogGroups) {
      if (!seen.has(item.id)) ordered.push(item)
    }
    return ordered
  }, [keepOrder, orderedCatalogGroups, freezeState, freezeKey])

  const pendingBetterCount =
    search && searchSort === '综合相关' && freezeState.key === freezeKey
      ? freezeState.pendingBetter.length
      : 0

  function applyFreshRanking() {
    setFreezeState({
      key: freezeKey,
      order: orderedCatalogGroups.map((g) => g.id),
      pendingBetter: [],
    })
    setVisibleCount(60)
    sectionRef.current?.closest<HTMLElement>('.scroll')?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  const loading = probing || !done
  const canLoad = !pageFailed && batches.some((b) => !b.loading && !b.error && !b.ended)
  const narrowing = facets.some(({ label }) => Boolean(criteria[label]))
  const isFiltering = !search && !live && (narrowing || hasFallbackBatch)

  const backfillKey = JSON.stringify([page, category, criteria, hasFallbackBatch])
  const [backfill, setBackfill] = useState({
    key: backfillKey,
    pages: 0,
    emptyStreak: 0,
    lastCount: 0,
    pending: false,
  })
  const activeBackfill =
    backfill.key === backfillKey
      ? backfill
      : { key: backfillKey, pages: 0, emptyStreak: 0, lastCount: 0, pending: false }

  useLayoutEffect(() => {
    if (!isFiltering || loading || inspected) return
    let nextEmptyStreak = activeBackfill.emptyStreak
    if (activeBackfill.pending) {
      const added = displayGroups.length - activeBackfill.lastCount
      nextEmptyStreak = added > 0 ? 0 : activeBackfill.emptyStreak + 1
    }
    const scroller = sectionRef.current?.closest<HTMLElement>('.scroll')
    const underfilled = scroller ? scroller.scrollHeight - scroller.clientHeight < 160 : false
    const needsMore = displayGroups.length < MIN_FILTERED_ITEMS || underfilled
    const canAutoContinue =
      canLoad &&
      needsMore &&
      activeBackfill.pages < MAX_AUTO_BACKFILL_PAGES &&
      nextEmptyStreak < MAX_EMPTY_BACKFILL_STREAK

    if (canAutoContinue) {
      setBackfill({
        key: backfillKey,
        pages: activeBackfill.pages + 1,
        emptyStreak: nextEmptyStreak,
        lastCount: displayGroups.length,
        pending: true,
      })
      more()
    } else if (activeBackfill.pending) {
      setBackfill({
        key: backfillKey,
        pages: activeBackfill.pages,
        emptyStreak: nextEmptyStreak,
        lastCount: displayGroups.length,
        pending: false,
      })
    }
  }, [
    isFiltering,
    loading,
    canLoad,
    inspected,
    displayGroups.length,
    backfillKey,
    activeBackfill.pages,
    activeBackfill.emptyStreak,
    activeBackfill.lastCount,
    activeBackfill.pending,
    more,
  ])

  const virtualLive = live && displayGroups.length > LIVE_VIRTUAL_THRESHOLD
  const visible = useMemo(
    () => (virtualLive ? displayGroups : displayGroups.slice(0, visibleCount)),
    [displayGroups, visibleCount, virtualLive],
  )
  const details = inspected && (displayGroups.find((cg) => cg.id === inspected.id) ?? inspected)

  const virtualized = virtualLive || visible.length > CATALOG_VIRTUAL_THRESHOLD
  const hasHidden = !virtualLive && visibleCount < displayGroups.length
  const searchSubset = search && (searchTab !== '全部' || searchRegion !== '全部' || searchYear !== '全部')
  const canAutoLoadByScroll = !loading && canLoad && !(isFiltering && activeBackfill.pending)
  const backfillLimitReached =
    isFiltering &&
    (activeBackfill.emptyStreak >= MAX_EMPTY_BACKFILL_STREAK ||
      activeBackfill.pages >= MAX_AUTO_BACKFILL_PAGES)
  const sentinel = useAutoLoad(
    !inspected && (hasHidden || canAutoLoadByScroll),
    () => {
      if (hasHidden) setVisibleCount((n) => n + 60)
      else more()
    },
    freezeKey,
    visible.length,
    (searchSubset && visible.length > 0) || backfillLimitReached,
  )

  function updateFilters(change: Partial<ChannelFilters>) {
    onFilter?.({ ...filters, ...change })
    setVisibleCount(60)
  }

  function changeCategory(next: string) {
    if (next === category) return
    updateFilters({
      selected: next,
      criteria: page === '短剧' ? {} : criteria,
    })
    setInspected(undefined)
  }

  function chooseFacet(label: string, item: string) {
    updateFilters({ criteria: { ...criteria, [label]: item === '全部' ? '' : item } })
  }

  const applied = facets
    .filter(({ label }) => criteria[label])
    .map(({ label }) => ({ label, value: criteria[label], remove: () => chooseFacet(label, '全部') }))
  if (primaryFacet && category !== options[0])
    applied.unshift({ label: primaryFacet.label, value: category, remove: () => changeCategory(options[0]) })
  const dirty = applied.length > 0 || sort !== '综合'
  const searchDirty =
    searchTab !== '全部' || searchSort !== '综合相关' || searchRegion !== '全部' || searchYear !== '全部'

  function reset() {
    updateFilters({ ...defaultFilters, collapsed })
    setInspected(undefined)
  }

  function resetSearchFilters() {
    setSearchTab('全部')
    setSearchSort('综合相关')
    setSearchRegion('全部')
    setSearchYear('全部')
    setVisibleCount(60)
  }

  const showSkeleton = loading && !displayGroups.length
  const noResults = !loading && !displayGroups.length
  const failed = pageFailed || (noResults && !canLoad && batches.some((b) => b.error))

  return (
    <section
      ref={sectionRef}
      className={cn('content', search ? 'page' : 'catalog-page pt-[calc(var(--nav)+12px)]')}
      aria-label={page}
      aria-busy={loading}
    >
      {search ? (
        <>
          {children}
          <div className="search-controls mb-5 flex flex-col gap-2">
            <div className="search-tabs-bar h-9 min-w-0 overflow-x-auto overflow-y-hidden scroll-smooth">
              <div
                role="tablist"
                onKeyDown={moveButtonFocus}
                aria-label="结果分类"
                className="search-tabs flex h-9 w-max items-center gap-1.5 px-0.5"
              >
                {visibleSearchTabs.map((tab) => {
                  const activeTab = searchTab === tab
                  const count = tabCounts.get(tab) ?? 0
                  return (
                    <button
                      key={tab}
                      type="button"
                      role="tab"
                      tabIndex={activeTab ? 0 : -1}
                      aria-selected={activeTab}
                      className={cn(
                        'search-tab flex h-8 shrink-0 items-center gap-1.5 rounded-choice border px-3 text-[13px] whitespace-nowrap transition-[background-color,border-color,color] duration-150 focus-visible:outline-offset-0',
                        activeTab
                          ? 'border-selected-line bg-[var(--selected-fill)] font-semibold text-selected-text'
                          : 'border-transparent bg-transparent font-medium text-muted hover:bg-white/7 hover:text-white',
                      )}
                      onClick={() => {
                        setSearchTab(tab)
                        setVisibleCount(60)
                      }}
                    >
                      <span>{tab}</span>
                      {(count > 0 || tab === '全部') && (
                        <span
                          className={cn(
                            'text-[11px] tabular-nums',
                            activeTab ? 'text-[var(--selected-text)]/85' : 'text-muted/80',
                          )}
                        >
                          {count}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
            <div className="search-toolbar flex min-h-8 flex-wrap items-center gap-x-3 gap-y-2 [&>.facets]:shrink-0 [&>.facets]:flex-nowrap">
              <Choices
                variant="facets"
                label="排序"
                value={searchSort}
                items={SEARCH_SORT_OPTIONS.map((label) => [label, label])}
                onChoose={(next) => {
                  setSearchSort(next)
                  setVisibleCount(60)
                }}
              />
              <div className="ml-auto flex flex-wrap items-center gap-2 max-[590px]:ml-0">
                <Select
                  ariaLabel="筛选地区"
                  variant="filter"
                  align="end"
                  active={searchRegion !== '全部'}
                  value={searchRegion}
                  options={searchRegionOptions}
                  onChange={(next) => {
                    setSearchRegion(next)
                    setVisibleCount(60)
                  }}
                />
                <Select
                  ariaLabel="筛选年份"
                  variant="filter"
                  align="end"
                  active={searchYear !== '全部'}
                  value={searchYear}
                  options={searchYearOptions}
                  onChange={(next) => {
                    setSearchYear(next)
                    setVisibleCount(60)
                  }}
                />
                {searchDirty && (
                  <button
                    type="button"
                    className="text-button flex h-8 items-center gap-1 text-[13px] whitespace-nowrap"
                    onClick={resetSearchFilters}
                  >
                    <RotateCcw size={13} />
                    重置
                  </button>
                )}
              </div>
            </div>
          </div>
          {pendingBetterCount > 0 && (
            <div
              role="status"
              aria-live="polite"
              className="stale-sort-banner sticky top-[calc(var(--nav)+10px)] z-4 h-0 overflow-visible flex justify-center pointer-events-none"
            >
              <button
                type="button"
                className="stale-sort-pill pointer-events-auto inline-flex h-8 items-center gap-2 rounded-full border border-selected-line bg-[#221d1af0] px-4 text-[13px] font-medium text-[#ffd8bd] shadow-[0_8px_24px_#00000075] backdrop-blur-md transition-colors hover:border-selected-text hover:bg-[#2c231dfa] hover:text-white"
                onClick={applyFreshRanking}
              >
                <ArrowUp size={14} className="text-accent" />
                <span>发现 {pendingBetterCount} 条更相关结果 · 更新排序</span>
              </button>
            </div>
          )}
        </>
      ) : live ? (
        <div className="channel-tools mb-5 flex min-h-8 flex-wrap items-center gap-[22px]">
          <FilterRow
            label="频道"
            options={options}
            value={category}
            choose={changeCategory}
            expandable={false}
          />
          {active.length > 0 && (
            <div className="ml-auto w-[min(238px,100%)]">
              <FilterField
                value={channelFilter}
                onChange={(value) => {
                  setChannelFilter(value)
                  setVisibleCount(60)
                }}
                placeholder="筛选频道"
                aria-label="筛选频道"
              />
            </div>
          )}
        </div>
      ) : (
        <div className="catalog-filters mb-5 flex flex-col gap-1.5 max-[1040px]:gap-[3px]">
          <div className="filter-tools flex min-h-8 items-center justify-between gap-2">
            <Choices
              variant="facets"
              label="排序"
              value={sort}
              items={CATALOG_SORT_OPTIONS.map((label) => [label, label])}
              onChoose={(next) => updateFilters({ sort: next })}
            />
            <div className="row shrink-0">
              {dirty && (
                <button
                  type="button"
                  className="text-button h-8 gap-1 text-[13px]"
                  onClick={(event) => {
                    reset()
                    if (event.detail === 0) filterToggle.current?.focus()
                  }}
                >
                  <RotateCcw size={14} />
                  <span className="max-[590px]:sr-only">重置</span>
                </button>
              )}
              <button
                ref={filterToggle}
                type="button"
                className="text-button h-8 gap-1 overflow-clip text-[13px]"
                aria-expanded={!collapsed}
                aria-label={collapsed ? '展开筛选' : '收起筛选'}
                onClick={() => onFilter?.({ ...filters, collapsed: !collapsed })}
              >
                筛选
                <ChevronDown size={14} className={cn('transition-transform duration-300 ease-spring-snappy', !collapsed && 'rotate-180')} />
              </button>
            </div>
          </div>
          {collapsed ? (
            applied.length > 0 && (
              <div className="flex flex-wrap gap-x-4" role="group" aria-label="已选条件">
                {applied.map(({ label, value, remove }) => (
                  <button
                    key={label}
                    className="min-h-8 gap-1 text-[13px] text-selected-text hover:text-white"
                    aria-label={`移除${label} ${value}`}
                    onClick={(event) => {
                      remove()
                      if (event.detail === 0) filterToggle.current?.focus()
                    }}
                  >
                    {value}
                    <X size={13} />
                  </button>
                ))}
              </div>
            )
          ) : (
            <>
              {primaryFacet && (
                <FilterRow
                  label={primaryFacet.label}
                  options={primaryFacet.options}
                  value={category}
                  choose={changeCategory}
                />
              )}
              {facets.map(({ label, options: facetOptions }) => (
                <FilterRow
                  key={label}
                  label={label}
                  options={['全部', ...facetOptions]}
                  value={criteria[label] || '全部'}
                  choose={(item) => chooseFacet(label, item)}
                />
              ))}
            </>
          )}
        </div>
      )}

      {showSkeleton ? (
        <CatalogSkeleton live={live} />
      ) : virtualized ? (
        <VirtualGrid items={visible} live={live} actions={actions} onInspect={setInspected} />
      ) : (
        <div className={cn('grid card-grid', live && 'live')} onKeyDown={moveButtonFocus}>
          {visible.map((cg) => (
            <Card
              key={cg.id}
              station={live}
              actions={actions}
              group={cg.members}
              onInspect={() => setInspected(cg)}
            />
          ))}
        </div>
      )}
      {details && (
        <FilmDialog
          group={details.members}
          actions={actions}
          entry={actions.progress(details.members[0])}
          close={() => setInspected(undefined)}
        />
      )}
      <div ref={sentinel} className="result-end h-px" aria-hidden="true" />
      {searchOnly ? (
        <Empty icon={FilmIcon}>
          当前点播片源仅支持搜索
          <button className="secondary" onClick={onSearch}>
            搜索影片
          </button>
        </Empty>
      ) : noResults && !active.length ? (
        <Empty icon={FilmIcon}>
          请先启用对应片源
          <button className="secondary" onClick={() => navigate('片源管理')}>
            管理片源
          </button>
        </Empty>
      ) : failed && !loading && !hasHidden ? (
        <div className="loading justify-center gap-3.5 p-10 text-[15px] text-muted" role="alert">
          {displayGroups.length ? '后续内容加载失败' : search ? '搜索暂时不可用' : '暂时无法加载内容'}
          <button className="secondary" onClick={retry}>
            重试
          </button>
        </div>
      ) : noResults ? (
        <Empty icon={SearchX}>
          {canLoad ? '暂未找到匹配的内容' : '没有匹配的内容'}
          <div className="row mt-1 gap-3">
            {(narrowing || searchDirty) && (
              <button type="button" className="text-button" onClick={search ? resetSearchFilters : reset}>
                重置筛选
              </button>
            )}
          </div>
        </Empty>
      ) : (
        loading && (
          <div
            className={
              showSkeleton ? 'sr-only' : 'loading result-loading justify-center gap-3.5 p-5 text-[15px] text-muted'
            }
            role="status"
            aria-label={search ? '正在搜索' : '正在加载'}
          >
            {!showSkeleton && <LoaderCircle size={18} className="spin" />}
          </div>
        )
      )}
    </section>
  )
}
