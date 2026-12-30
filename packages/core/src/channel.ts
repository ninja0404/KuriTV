import { categoriesFor, type Category } from './categories'
import type { CatalogGroup, Film, Source, SourceTaxonomy } from './model'
import { isShortDrama } from './shortDrama'

export type ChannelRequest = {
  source: Source
  category?: Category
  categoryId?: number
  allowedCategories?: number[]
  fallbackParent?: boolean
  maxPages?: number
}

export type TaxonomyLookup = ReadonlyMap<string, SourceTaxonomy> | Record<string, SourceTaxonomy>

const EXTRA_MOVIE_TYPES = new Set(['奇幻', '冒险', '动画', '其他'])
const MAX_FALLBACK_SOURCES = 3
const MAX_FALLBACK_PAGES = 2

function getTaxonomy(taxonomies: TaxonomyLookup | undefined, url: string): SourceTaxonomy | undefined {
  if (!taxonomies) return undefined
  return taxonomies instanceof Map ? taxonomies.get(url) : (taxonomies as Record<string, SourceTaxonomy>)[url]
}

function validPositiveIds(ids?: readonly number[]) {
  return [...new Set((ids ?? []).filter((id) => Number.isInteger(id) && id > 0))]
}

function directIdsFor(source: Source, label: string, taxonomies?: TaxonomyLookup): number[] {
  if (source.kind !== 'cms') return []
  const taxonomy = getTaxonomy(taxonomies, source.url)
  const probed = validPositiveIds(taxonomy?.categories[label])
  if (probed.length) return probed
  const builtin = source.categories?.[label as Category] ?? 0
  return Number.isInteger(builtin) && builtin > 0 ? [builtin] : []
}

function directRequests(source: Source, category: Category | undefined, ids: number[]): ChannelRequest[] {
  return ids.map((categoryId) => {
    if (!category) return { source, categoryId }
    if (source.categories?.[category] === categoryId) return { source, category }
    return { source, category, categoryId }
  })
}

export function resolveRequestCategory(req: ChannelRequest): {
  category?: number
  allowedCategories?: number[]
} {
  const category = req.categoryId ?? (req.category ? req.source.categories?.[req.category] : undefined)
  return {
    category: category !== undefined && Number.isInteger(category) && category > 0 ? category : undefined,
    allowedCategories: req.allowedCategories?.length ? req.allowedCategories : undefined,
  }
}

export function channelFilms(channel: string, films: Film[]) {
  if (channel === '短剧') return films.filter(isShortDrama)
  return films
}

export function channelMatches(title: string, query: string) {
  const clean = (v: string) =>
    v
      .toLowerCase()
      .replace(/[\s＿_－-]/g, '')
      .replace(/＋/g, '+')
      .replace(/^(中央电视台|央视|中央)/, 'cctv')
  const term = clean(query)
  const value = clean(title)
  if (/^cctv\d+[+k]?$/.test(term)) return value.match(/^cctv\d+[+k]?/)?.[0] === term
  return value.includes(term)
}

export function channelRequests(
  page: string,
  sources: Source[],
  selection: string,
  taxonomies?: TaxonomyLookup,
): ChannelRequest[] {
  if (page === '搜索') return sources.map((source) => ({ source }))
  if (page === '直播') return sources.filter((s) => s.kind === 'm3u').map((source) => ({ source }))

  const categories = categoriesFor(page)
  if (!categories.length) return []

  const cmsSources = sources.filter((source) => source.kind === 'cms')

  if (selection !== '全部') {
    const matchedCategory = categories.find((c) => c === selection)
    const allowedSelection =
      matchedCategory !== undefined || (page === '电影' && EXTRA_MOVIE_TYPES.has(selection))
    if (!allowedSelection) return []

    const direct: ChannelRequest[] = []
    const usedUrls = new Set<string>()
    for (const source of cmsSources) {
      const ids = directIdsFor(source, selection, taxonomies)
      if (!ids.length) continue
      usedUrls.add(source.url)
      direct.push(...directRequests(source, matchedCategory, ids))
    }

    if (usedUrls.size >= 2) return direct

    const fallbacks: ChannelRequest[] = []
    for (const source of cmsSources) {
      if (usedUrls.has(source.url)) continue
      const taxonomy = getTaxonomy(taxonomies, source.url)
      const parentId = taxonomy?.parents[page] ?? (page === '短剧' ? source.categories?.短剧 : undefined)
      if (!parentId || !Number.isInteger(parentId) || parentId <= 0) continue
      const children = validPositiveIds(taxonomy?.childrenByParent[String(parentId)])
      const req: ChannelRequest = {
        source,
        categoryId: parentId,
        fallbackParent: true,
        maxPages: MAX_FALLBACK_PAGES,
      }
      if (matchedCategory) req.category = matchedCategory
      if (children.length) req.allowedCategories = children
      fallbacks.push(req)
      if (fallbacks.length >= MAX_FALLBACK_SOURCES) break
    }
    return [...direct, ...fallbacks]
  }

  const eligible = (category: Category) =>
    cmsSources
      .map((source) => ({ source, ids: directIdsFor(source, category, taxonomies) }))
      .filter(({ ids }) => ids.length > 0)

  const counts = new Map<string, number>()
  const count = (source: Source) => counts.get(source.url) ?? 0
  const assigned = categories
    .map((category) => ({ category, candidates: eligible(category) }))
    .filter(({ candidates }) => candidates.length)
    .slice(0, 10)
    .sort((a, b) => a.candidates.length - b.candidates.length)
    .flatMap(({ category, candidates }) => {
      const picked = candidates.reduce((a, b) => (count(a.source) <= count(b.source) ? a : b))
      counts.set(picked.source.url, count(picked.source) + picked.ids.length)
      return directRequests(picked.source, category, picked.ids)
    })
    .sort((a, b) => categories.indexOf(a.category!) - categories.indexOf(b.category!))

  if (assigned.length < 10) {
    const represented = new Set(assigned.map((r) => r.source.url))
    for (const source of cmsSources) {
      if (represented.has(source.url)) continue
      if (page === '短剧') {
        const generalIds = directIdsFor(source, '短剧', taxonomies)
        if (generalIds.length) {
          const room = 10 - assigned.length
          assigned.push(...directRequests(source, '短剧', generalIds.slice(0, room)))
          represented.add(source.url)
          if (assigned.length >= 10) break
          continue
        }
      }
      const taxonomy = getTaxonomy(taxonomies, source.url)
      const parentId = taxonomy?.parents[page]
      if (!parentId || !Number.isInteger(parentId) || parentId <= 0) continue
      const children = validPositiveIds(taxonomy.childrenByParent[String(parentId)])
      const req: ChannelRequest = { source, categoryId: parentId }
      if (children.length) req.allowedCategories = children
      assigned.push(req)
      represented.add(source.url)
      if (assigned.length >= 10) break
    }
  }

  return assigned
}

function popularityBySource(groups: Film[][]) {
  const ranks = new Map<string, Map<number, number>>()
  for (const group of groups) {
    for (const { source, hits } of group) {
      if (hits === undefined || !Number.isSafeInteger(hits) || hits <= 0) continue
      let values = ranks.get(source.url)
      if (!values) {
        values = new Map()
        ranks.set(source.url, values)
      }
      values.set(hits, 0)
    }
  }
  for (const values of ranks.values()) {
    const ordered = [...values.keys()].sort((a, b) => a - b)
    ordered.forEach((hits, index) => {
      // A single distinct count provides no rank, but still precedes missing data.
      values.set(hits, ordered.length === 1 ? Number.EPSILON : (index + 1) / ordered.length)
    })
  }
  return (film: Film) => ranks.get(film.source.url)?.get(film.hits ?? 0) ?? 0
}

export function latestUpdatedTime(group: readonly Film[]): number {
  let max = 0
  for (const f of group) {
    if (!f.updated) continue
    const parsed = Date.parse(f.updated.replace(' ', 'T'))
    if (parsed > max) max = parsed
  }
  return max
}

export function groupRating(group: readonly Film[], catalogGroup?: CatalogGroup): number {
  if (catalogGroup?.rating !== undefined) return catalogGroup.rating
  let max = 0
  for (const f of group) {
    if (f.rating !== undefined && f.rating > max) max = f.rating
  }
  return max
}

export function catalogOrder(groups: Film[][], catalogGroups?: readonly CatalogGroup[]) {
  const popularity = popularityBySource(groups)
  const scores = new Map<Film[], Record<string, number>>()
  const enabled = new Set<string>()
  const metaByGroup = new Map<Film[], CatalogGroup>()
  if (catalogGroups) {
    for (const cg of catalogGroups) metaByGroup.set(cg.members, cg)
  }
  for (const group of groups) {
    const cg = metaByGroup.get(group)
    const metrics = {
      综合: cg?.score ?? 0,
      最热: Math.max(...group.map(popularity)),
      最新: latestUpdatedTime(group),
      高分好评: groupRating(group, cg),
    }
    scores.set(group, metrics)
    for (const [key, value] of Object.entries(metrics)) if (key !== '综合' && value > 0) enabled.add(key)
  }
  const options = ['最热', '最新', '高分好评'].filter((label) => enabled.has(label))
  return {
    options,
    compare: (a: Film[], b: Film[], label: string) =>
      (scores.get(b)?.[label] ?? 0) - (scores.get(a)?.[label] ?? 0),
  }
}
