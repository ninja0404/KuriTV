import { types } from './categories.ts'
import type { CanonicalMeta, CatalogGroup, Episode, Film, Source } from './model'

export function external(title: string, urls: Episode[], kind: 'file' | 'link', key = urls[0].url): Film {
  const name = kind === 'link' ? '网络视频' : '本地视频'
  return {
    title,
    key,
    image: '',
    genre: name,
    summary: '',
    year: '',
    note: '',
    source: { kind, name, url: '' },
    lines: [{ name, episodes: urls }],
  }
}

export function availableFilms(group: Film[], sources: Source[]) {
  return group.filter(
    ({ source }) =>
      source.kind === 'studio' ||
      source.kind === 'file' ||
      source.kind === 'link' ||
      sources.some((s) => s.kind === source.kind && s.url === source.url),
  )
}

export function filmId(f: Film) {
  return [f.source.kind, f.source.url, f.key].join('|')
}

export function validDoubanId(value?: string): string | undefined {
  const raw = value?.trim()
  if (!raw || !/^[1-9]\d*$/.test(raw)) return undefined
  if (raw.length >= 7) {
    if (/^(\d)\1+$/.test(raw)) return undefined
    let asc = true
    let desc = true
    for (let i = 1; i < raw.length; i++) {
      const diff = raw.charCodeAt(i) - raw.charCodeAt(i - 1)
      if (diff !== 1) asc = false
      if (diff !== -1) desc = false
    }
    if (asc || desc) return undefined
  }
  return raw
}

export function parseFilmYear(value?: string | number): number | undefined {
  if (typeof value === 'number') {
    const max = new Date().getFullYear() + 1
    return Number.isInteger(value) && value >= 1888 && value <= max ? value : undefined
  }
  const match = value?.trim().match(/^(\d{4})(?:年|[-–])?$/)
  if (!match) return undefined
  const year = Number(match[1])
  const max = new Date().getFullYear() + 1
  return year >= 1888 && year <= max ? year : undefined
}

export function normalizeTitle(title: string) {
  return title.normalize('NFKC').toLowerCase().replace(/\s+/g, '')
}

function people(raw = '') {
  return raw
    .split(/[,，/／、;；|｜\n\t]/)
    .map((s) => normalizeTitle(s).replace(/[^\p{L}\p{N}]/gu, ''))
    .filter((s) => s && !/^(未知|暂无|内详|不详|佚名|无|待定|null|unknown|none)$/.test(s))
}

const movieGenre =
  /^(?:电影|(?:剧情|动作|喜剧|爱情|恐怖|惊悚|科幻|战争|历史|悬疑|奇幻|冒险|犯罪|武侠|灾难|家庭|传记|音乐|院线)片?)$/
const tvGenre = /^(?:内地|国产|大陆|中国大陆)(?:剧|电视剧)?$|^电视剧$/

export function rawFeatureKind(genre: string) {
  if (movieGenre.test(genre)) return 'movie'
  if (tvGenre.test(genre)) return 'tv'
}

const shortDramaGenres = new Set<string>(['短剧', '反转爽文', ...types.短剧])

function identity(film: Film) {
  const meta = film.canonical
  if (!meta) {
    return {
      bucket: shortDramaGenres.has(film.genre) ? 'short_drama' : (rawFeatureKind(film.genre) ?? film.genre),
      normTitle: normalizeTitle(film.title),
      year: parseFilmYear(film.year),
      partKey: undefined,
    }
  }
  const { contentClass, primaryKind, normTitle, year, partKey } = meta
  const bucket = contentClass === 'feature' || contentClass === 'unknown' ? primaryKind : contentClass
  return { bucket, normTitle, year, partKey }
}

export function groupId(f: Film) {
  if (f.workId) return f.workId
  if (f.source.kind === 'm3u') {
    const title = f.canonical?.contentClass === 'live' ? f.canonical.normTitle : normalizeTitle(f.title)
    return title ? 'live:' + title : 'film:' + filmId(f)
  }
  if (f.source.kind !== 'cms') return 'film:' + filmId(f)
  const { year, partKey, normTitle, bucket } = identity(f)
  if (bucket === 'live' && normTitle) return 'live:' + normTitle
  if (bucket === 'archive' || !normTitle) return 'film:' + filmId(f)
  const part = partKey ? ':' + partKey : ''
  const douban = validDoubanId(f.douban)
  if (douban) return 'douban:' + bucket + ':' + douban + part
  if (!year && [...normTitle].length <= 2) return 'film:' + filmId(f)
  const actor = bucket === 'short_drama' && people(f.cast).sort()[0]
  return (
    'work:' + bucket + ':' + normTitle + part + (year ? ':' + year : '') + (actor ? ':cast:' + actor : '')
  )
}

export function sameWork(a: Film, b: Film): boolean {
  if (a.workId && b.workId) return a.workId === b.workId
  if (a.source.kind !== 'cms' || b.source.kind !== 'cms') return groupId(a) === groupId(b)
  const ma = identity(a)
  const mb = identity(b)
  if (ma.bucket !== mb.bucket) return false
  const da = validDoubanId(a.douban)
  const db = validDoubanId(b.douban)
  if (ma.partKey !== mb.partKey) return false
  if (da && db) {
    return da === db && consistentDouban(ma, mb, [a], [b])
  }
  if (!ma.normTitle || ma.normTitle !== mb.normTitle || ma.year !== mb.year) return false
  if (ma.bucket === 'short_drama') {
    const left = people(a.cast)
    const right = people(b.cast)
    if (left.length && right.length && !left.some((name) => right.includes(name))) return false
  }
  return !!ma.year || groupId(a) === groupId(b)
}

export function isReleaseDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function releaseDate(film: Film, group = film.alternatives) {
  if (isReleaseDate(film.releaseDate)) return film.releaseDate
  if (!group?.length) return
  let douban = validDoubanId(film.douban)
  for (const candidate of group) {
    const candidateDouban = validDoubanId(candidate.douban)
    if (douban && candidateDouban && candidateDouban !== douban) continue
    if (!sameWork(film, candidate)) continue
    douban ||= candidateDouban
    if (isReleaseDate(candidate.releaseDate)) return candidate.releaseDate
  }
}

export function splitField(value?: string) {
  return (
    value
      ?.trim()
      .split(/[\s,，、/／|｜;；]+/)
      .map((item) => item.trim())
      .filter(Boolean) ?? []
  )
}

export function normalizeRegionToken(area: string) {
  return area.replace(/^(?:中国)?(?:内地|大陆)$/, '内地').replace(/^(香港|台湾|澳门)$/, '中国$1')
}

function median(values: number[]): number | undefined {
  if (!values.length) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function withWorkId(group: CatalogGroup, id: string): CatalogGroup {
  return {
    ...group,
    id,
    members: group.members.map((f) => (groupId(f) === id ? f : { ...f, workId: id })),
  }
}

type Identity = Pick<CanonicalMeta, 'year' | 'normTitle'>

function consistentDouban(left: Identity, right: Identity, a: Film[], b: Film[]) {
  if (left.year && right.year && Math.abs(left.year - right.year) > 2) return false
  if (left.normTitle === right.normTitle) return true
  const overlap = (values: (film: Film) => string[]) => {
    const known = new Set(a.flatMap(values))
    return b.some((f) => values(f).some((value) => known.has(value)))
  }
  return (
    overlap((f) =>
      [f.canonical?.normTitle ?? f.title, ...(f.subTitle?.split(/[,，、/／|｜;；]/) ?? []), f.en ?? '']
        .map(normalizeTitle)
        .filter(Boolean),
    ) ||
    overlap((f) => people(f.director)) ||
    overlap((f) => people(f.cast))
  )
}

function disambiguateGroups(groups: CatalogGroup[]) {
  const first = new Map<string, CatalogGroup>()
  const conflicts = new Set<string>()
  for (const group of groups) {
    if (!group.id.startsWith('douban:')) continue
    const root = group.id.split(':', group.canonical.partKey ? 4 : 3).join(':')
    const prev = first.get(root)
    if (
      root !== group.id ||
      (prev && !consistentDouban(prev.canonical, group.canonical, prev.members, group.members))
    ) {
      conflicts.add(root)
    } else if (!prev) first.set(root, group)
  }
  if (!conflicts.size) return groups
  return groups.map((group) => {
    if (!conflicts.has(group.id)) return group
    const year = group.members[0].canonical?.year ?? group.canonical.year ?? ''
    return withWorkId(group, group.id + ':' + year + ':' + group.canonical.normTitle)
  })
}

export function unrankedGroup(film: Film): CatalogGroup {
  return {
    id: groupId(film),
    canonical: film.canonical ?? {
      contentClass: 'unknown',
      primaryKind: 'other',
      secondaryKinds: [],
      confidence: 'low',
      normTitle: normalizeTitle(film.title),
      genres: [],
      regions: [],
    },
    score: 0,
    independentSources: 1,
    rating: film.rating,
    releaseDate: film.releaseDate,
    members: [film],
  }
}

export function mergeCatalogGroups(existing: CatalogGroup[], incoming: CatalogGroup[]): CatalogGroup[] {
  if (!incoming.length) return existing
  const byId = new Map<string, number>()
  const merged: CatalogGroup[] = []
  for (const next of disambiguateGroups(existing.concat(incoming))) {
    const idx = byId.get(next.id)
    if (idx === undefined) {
      byId.set(next.id, merged.length)
      merged.push(next)
      continue
    }
    const prev = merged[idx]
    const members = new Map(prev.members.map((film) => [filmId(film), film]))
    for (const m of next.members) members.set(filmId(m), m)
    const films = [...members.values()]
    const left = prev.canonical
    const right = next.canonical
    const ratings = films.flatMap((film) =>
      film.rating && film.rating > 0 && film.rating <= 10 ? [film.rating] : [],
    )
    merged[idx] = {
      ...prev,
      canonical: {
        ...left,
        genres: [...new Set([...left.genres, ...right.genres])],
        regions: [...new Set([...left.regions, ...right.regions])],
        secondaryKinds: [...new Set([...left.secondaryKinds, ...right.secondaryKinds])],
        year: left.year ?? right.year,
        status: right.status === 'completed' ? right.status : (left.status ?? right.status),
      },
      members: films,
      independentSources: new Set(films.map((film) => film.canonical?.fingerprint || film.source.url)).size,
      rating: median(ratings) ?? next.rating ?? prev.rating,
      releaseDate: prev.releaseDate ?? next.releaseDate ?? releaseDate(films[0], films),
      score: Math.max(prev.score, next.score),
    }
  }
  return merged
}

export function savedFilm(film: Film, options: Film[]): Film {
  const alternatives = options
    .filter((f) => filmId(f) !== filmId(film))
    .map(({ alternatives: _, ...value }) => value)
  return { ...film, alternatives: alternatives.length ? alternatives : film.alternatives }
}

export function variants(f: Film) {
  return [f, ...(f.alternatives || [])]
}
