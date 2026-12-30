import { types } from './categories'
import { normalizeRegionToken, parseFilmYear, splitField } from './films'
import type { CanonicalMeta, Film, Line } from './model'

export type Facet = {
  label: string
  options: readonly string[]
  matches: (group: Film[], option: string, canonical?: CanonicalMeta) => boolean
}

export type PrimaryFacet = {
  label: string
  options: readonly string[]
}

export const CATALOG_SORT_OPTIONS = ['综合', '最热', '最新', '高分好评'] as const
export type CatalogSortOption = (typeof CATALOG_SORT_OPTIONS)[number]

export const SEARCH_SORT_OPTIONS = ['综合相关', '最新上线', '高分好评'] as const
export type SearchSortOption = (typeof SEARCH_SORT_OPTIONS)[number]

export const SEARCH_TABS = [
  '全部',
  '电影',
  '电视剧',
  '短剧',
  '动漫',
  '综艺',
  '纪录片',
  '体育',
  '解说/预告',
  '其他',
] as const
export type SearchTab = (typeof SEARCH_TABS)[number]

const MOVIE_PRIMARY_TYPES = [
  '全部',
  '剧情',
  '喜剧',
  '动作',
  '爱情',
  '科幻',
  '悬疑',
  '犯罪',
  '恐怖',
  '战争',
  '灾难',
  '奇幻',
  '冒险',
  '动画',
  '其他',
] as const

const MOVIE_KNOWN_TYPES = new Set<string>(MOVIE_PRIMARY_TYPES.filter((t) => t !== '全部' && t !== '其他'))

const TOPIC_OPTIONS: Record<string, readonly string[]> = {
  电视剧: [
    '剧情',
    '爱情',
    '古装',
    '都市',
    '悬疑',
    '犯罪',
    '喜剧',
    '家庭',
    '青春',
    '奇幻',
    '科幻',
    '动作',
    '武侠',
    '仙侠',
    '历史',
    '战争',
    '谍战',
    '职场',
    '其他',
  ],
  动漫: [
    '热血',
    '冒险',
    '奇幻',
    '玄幻',
    '动作',
    '搞笑',
    '喜剧',
    '科幻',
    '恋爱',
    '校园',
    '日常',
    '治愈',
    '武侠',
    '仙侠',
    '古风',
    '悬疑',
    '运动',
    '机战',
    '少儿',
    '剧情',
    '其他',
  ],
  综艺: [
    '真人秀',
    '脱口秀',
    '音乐',
    '喜剧',
    '访谈',
    '竞技',
    '选秀',
    '游戏',
    '旅行',
    '生活',
    '美食',
    '亲子',
    '情感',
    '晚会',
    '舞蹈',
    '文化',
    '体育',
    '职场',
    '其他',
  ],
  纪录片: [
    '自然',
    '动物',
    '历史',
    '人文',
    '社会',
    '文化',
    '美食',
    '科技',
    '科学',
    '旅行',
    '地理',
    '人物',
    '艺术',
    '音乐',
    '军事',
    '犯罪',
    '考古',
    '海洋',
    '宇宙',
    '生态',
    '其他',
  ],
}

export const REGION_OPTIONS = [
  '内地',
  '中国香港',
  '中国台湾',
  '美国',
  '日本',
  '韩国',
  '英国',
  '法国',
  '泰国',
  '印度',
  '德国',
  '加拿大',
  '西班牙',
  '意大利',
  '澳大利亚',
  '其他',
] as const

const DOC_REGION_OPTIONS = [
  '内地',
  '中国香港',
  '中国台湾',
  '美国',
  '英国',
  '日本',
  '韩国',
  '法国',
  '德国',
  '加拿大',
  '澳大利亚',
  '其他',
] as const

const DRAMA_FORMAT_OPTIONS = ['分集', '合集'] as const
const PROGRESS_OPTIONS = ['已完结', '连载中'] as const
const KNOWN_REGIONS = new Set<string>(REGION_OPTIONS.filter((o) => o !== '其他'))
const DOC_KNOWN_REGIONS = new Set<string>(DOC_REGION_OPTIONS.filter((o) => o !== '其他'))

const TV_REGION_MAP: Record<string, readonly string[]> = {
  国产剧: ['内地'],
  欧美剧: ['美国', '英国', '法国', '德国', '加拿大', '西班牙', '意大利', '澳大利亚'],
  韩剧: ['韩国'],
  日剧: ['日本'],
  港剧: ['中国香港'],
  台剧: ['中国台湾'],
  泰剧: ['泰国'],
}

const ANIME_REGION_MAP: Record<string, readonly string[]> = {
  国漫: ['内地'],
  日韩动漫: ['日本', '韩国'],
  欧美动漫: ['美国', '英国', '法国', '加拿大'],
  港台动漫: ['中国香港', '中国台湾'],
}

const VARIETY_REGION_MAP: Record<string, readonly string[]> = {
  内地综艺: ['内地'],
  港台综艺: ['中国香港', '中国台湾'],
  日韩综艺: ['日本', '韩国'],
  欧美综艺: ['美国', '英国', '法国', '加拿大'],
}

function groupRegions(group: Film[], canonical?: CanonicalMeta): string[] {
  const result = new Set<string>()
  if (canonical?.regions.length) {
    for (const r of canonical.regions) result.add(normalizeRegionToken(r))
  }
  for (const film of group) {
    if (film.canonical?.regions.length) {
      for (const r of film.canonical.regions) result.add(normalizeRegionToken(r))
    } else if (film.area) {
      for (const r of splitField(film.area)) result.add(normalizeRegionToken(r))
    }
  }
  return [...result]
}

function groupGenres(group: Film[], canonical?: CanonicalMeta): string[] {
  const result = new Set<string>()
  if (canonical?.genres.length) {
    for (const g of canonical.genres) result.add(g)
  }
  for (const film of group) {
    if (film.canonical?.genres.length) {
      for (const g of film.canonical.genres) result.add(g)
    } else if (film.tags) {
      for (const g of splitField(film.tags)) result.add(g)
    }
  }
  return [...result]
}

function groupYears(group: Film[], canonical?: CanonicalMeta): number[] {
  const years = new Set<number>()
  const canonicalYear = parseFilmYear(canonical?.year)
  if (canonicalYear !== undefined) years.add(canonicalYear)
  for (const film of group) {
    const parsed = parseFilmYear(film.canonical?.year ?? film.year)
    if (parsed !== undefined) years.add(parsed)
  }
  return [...years]
}

function filmStatuses(film: Film): string[] {
  if (film.canonical?.status === 'completed') return ['已完结']
  if (film.canonical?.status === 'ongoing') return ['连载中']
  const value = film.note?.replace(/\s/g, '') ?? ''
  if (
    /^(?:全\d+[集话]|全集|已完结|全剧终|大结局)$/.test(value) ||
    /^(?:(?:更新至)?第?\d+[集话]|全剧|全集)?[（(]?(?:完结|大结局)[）)]?$/.test(value)
  )
    return ['已完结']
  if (/^(?:连载中?|更新中|正在更新|(?:已?更新[至到]?|更至|连载至)第?\d{1,4}[集话]?)$/.test(value))
    return ['连载中']
  return []
}

function groupStatuses(group: Film[], canonical?: CanonicalMeta): string[] {
  const result = new Set<string>()
  if (canonical?.status === 'completed') result.add('已完结')
  else if (canonical?.status === 'ongoing') result.add('连载中')
  for (const film of group) {
    for (const s of filmStatuses(film)) result.add(s)
  }
  return [...result]
}

const collectionLabel =
  /^(?:(?:已?更新至?)?(?:全集|合集|合全集|全剧合集|短剧合集|合成版)(?:完结|完整版|版)?|全\s*\d+\s*集\s*[（(【\[]?\s*(?:合全集|合集|全集|合成版)\s*[）)】\]]?)$/
const collectionSuffix = /(?:^|[-_\s（(【\[])(?:合全集|合成版)[）)】\]]?$/
const collectionExcluded = /预告|花絮|片花|解说|先导|特辑/

export function isCollection(film: Film, line: Line) {
  return (
    line.episodes.length === 1 &&
    [line.episodes[0].name, line.name, film.note].some((raw) => {
      const value = raw?.trim()
      return (
        !!value &&
        !collectionExcluded.test(value) &&
        (collectionLabel.test(value) || collectionSuffix.test(value))
      )
    })
  )
}

function format(film: Film, line: Line) {
  return line.episodes.length > 1 ? '分集' : isCollection(film, line) ? '合集' : ''
}

export function dramaSources(group: Film[], choice: string) {
  return group.flatMap((film) => {
    const lines = film.lines.filter((line) => format(film, line) === choice)
    return lines.length ? [{ ...film, lines }] : []
  })
}

export type YearBand = { min: number; max: number; label: string }

const yearBandsCache = new Map<number, YearBand[]>()

function cachedYearBands(now: number): readonly YearBand[] {
  let bands = yearBandsCache.get(now)
  if (!bands) {
    bands = []
    for (let end = now; end >= 2000; ) {
      const min = end > now - 11 ? end : Math.max(2000, end - 4)
      const label = min === end ? String(end) : min + '–' + end
      bands.push({ min, max: end, label })
      end = min - 1
    }
    bands.push(
      { min: 1990, max: 1999, label: '90年代' },
      { min: 1980, max: 1989, label: '80年代' },
      { min: 1888, max: 1979, label: '80年代前' },
    )
    yearBandsCache.set(now, bands)
  }
  return bands
}

export function yearBands(now = new Date().getFullYear()): YearBand[] {
  return cachedYearBands(now).map((band) => ({ ...band }))
}

function matchesWithOther(values: readonly string[], option: string, known: ReadonlySet<string>): boolean {
  if (option === '其他') return !values.some((v) => known.has(v))
  return values.includes(option)
}

function facetWithOther(
  label: string,
  options: readonly string[],
  extract: (group: Film[], canonical?: CanonicalMeta) => readonly string[],
  known: ReadonlySet<string> = new Set<string>(options.filter((o) => o !== '其他')),
): Facet {
  return {
    label,
    options,
    matches: (group, option, canonical) => matchesWithOther(extract(group, canonical), option, known),
  }
}

function matchesYearBand(years: readonly number[], option: string, bands: readonly YearBand[]): boolean {
  const band = bands.find((b) => b.label === option)
  if (!band) return false
  return years.some((year) => year >= band.min && year <= band.max)
}

export function primaryFacetFor(page: string): PrimaryFacet | null {
  switch (page) {
    case '电影':
      return { label: '类型', options: MOVIE_PRIMARY_TYPES }
    case '电视剧':
      return { label: '地区', options: ['全部', ...types.电视剧] }
    case '短剧':
      return { label: '题材', options: ['全部', ...types.短剧] }
    case '动漫':
      return { label: '分类', options: ['全部', ...types.动漫] }
    case '综艺':
      return { label: '地区', options: ['全部', ...types.综艺] }
    default:
      return null
  }
}

export function facetsFor(page: string, now = new Date().getFullYear()): Facet[] {
  const bands = cachedYearBands(now)
  const yearFacet: Facet = {
    label: '年份',
    options: bands.map((b) => b.label),
    matches: (group, option, canonical) => matchesYearBand(groupYears(group, canonical), option, bands),
  }
  const progressFacet: Facet = {
    label: '进度',
    options: PROGRESS_OPTIONS,
    matches: (group, option, canonical) => groupStatuses(group, canonical).includes(option),
  }

  switch (page) {
    case '电影':
      return [facetWithOther('地区', REGION_OPTIONS, groupRegions, KNOWN_REGIONS), yearFacet]
    case '电视剧':
      return [facetWithOther('题材', TOPIC_OPTIONS.电视剧, groupGenres), yearFacet, progressFacet]
    case '短剧':
      return [
        {
          label: '形态',
          options: DRAMA_FORMAT_OPTIONS,
          matches: (group, option) =>
            group.some((film) => film.lines.some((line) => format(film, line) === option)),
        },
        yearFacet,
      ]
    case '动漫':
      return [facetWithOther('题材', TOPIC_OPTIONS.动漫, groupGenres), yearFacet, progressFacet]
    case '综艺':
      return [facetWithOther('类型', TOPIC_OPTIONS.综艺, groupGenres), yearFacet]
    case '纪录片':
      return [
        facetWithOther('地区', DOC_REGION_OPTIONS, groupRegions, DOC_KNOWN_REGIONS),
        facetWithOther('主题', TOPIC_OPTIONS.纪录片, groupGenres),
        yearFacet,
      ]
    default:
      return []
  }
}

export function matchesPrimaryCategory(
  page: string,
  group: Film[],
  selection: string,
  canonical?: CanonicalMeta,
): boolean {
  if (!selection || selection === '全部') return true
  const meta = canonical ?? group[0]?.canonical

  if (page === '电影') {
    const genres = groupGenres(group, canonical)
    if (selection === '动画') {
      return (
        genres.includes('动画') ||
        meta?.primaryKind === 'anime' ||
        meta?.secondaryKinds.includes('anime') === true ||
        group.some((f) => /动画/.test(f.genre))
      )
    }
    if (selection === '其他') {
      const isAnime = meta?.secondaryKinds.includes('anime') || genres.includes('动画')
      if (isAnime) return false
      return !genres.some((g) => MOVIE_KNOWN_TYPES.has(g))
    }
    return genres.includes(selection) || group.some((f) => f.genre.includes(selection))
  }
  if (page === '电视剧') {
    const target = TV_REGION_MAP[selection]
    if (target) {
      const regions = groupRegions(group, canonical)
      return regions.some((r) => target.includes(r)) || group.some((f) => f.genre === selection)
    }
    if (selection === '海外剧') {
      const regions = groupRegions(group, canonical)
      return (
        (regions.length > 0 && !regions.includes('内地')) || group.some((f) => f.genre === '海外剧')
      )
    }
  }
  if (page === '动漫') {
    if (selection === '动画电影')
      return meta?.primaryKind === 'movie' || group.some((f) => f.genre === '动画电影')
    const target = ANIME_REGION_MAP[selection]
    if (target) {
      const regions = groupRegions(group, canonical)
      return regions.some((r) => target.includes(r)) || group.some((f) => f.genre === selection)
    }
  }
  if (page === '综艺') {
    const target = VARIETY_REGION_MAP[selection]
    if (target) {
      const regions = groupRegions(group, canonical)
      return regions.some((r) => target.includes(r)) || group.some((f) => f.genre === selection)
    }
  }
  const genres = groupGenres(group, canonical)
  return group.some((f) => f.genre === selection || genres.includes(selection))
}

export function matchesSearchTab(tab: SearchTab, group: Film[], canonical?: CanonicalMeta): boolean {
  if (tab === '全部') return true
  const meta = canonical ?? group[0]?.canonical
  if (!meta) return tab === '其他'
  if (meta.contentClass === 'sports') return tab === '体育'
  if (meta.contentClass === 'recap' || meta.contentClass === 'promo') return tab === '解说/预告'
  if (meta.contentClass === 'live' || meta.contentClass === 'archive') return tab === '其他'
  switch (tab) {
    case '电影':
      return meta.primaryKind === 'movie'
    case '电视剧':
      return meta.primaryKind === 'tv'
    case '短剧':
      return meta.primaryKind === 'short_drama'
    case '动漫':
      return meta.primaryKind === 'anime' || meta.secondaryKinds.includes('anime')
    case '综艺':
      return meta.primaryKind === 'variety'
    case '纪录片':
      return meta.primaryKind === 'documentary'
    case '其他':
      return meta.primaryKind === 'other'
    default:
      return false
  }
}

export function matchesSearchRegion(group: Film[], region: string, canonical?: CanonicalMeta): boolean {
  if (!region || region === '全部') return true
  return matchesWithOther(groupRegions(group, canonical), region, KNOWN_REGIONS)
}

export function matchesSearchYear(
  group: Film[],
  band: string,
  canonical?: CanonicalMeta,
  now = new Date().getFullYear(),
): boolean {
  if (!band || band === '全部') return true
  return matchesYearBand(groupYears(group, canonical), band, cachedYearBands(now))
}
