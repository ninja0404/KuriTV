import type { Category } from './categories'

export type RemoteKind = 'cms' | 'm3u' | 'archive' | 'nasa'
export type Kind = RemoteKind | 'studio' | 'file' | 'link'
export type NetworkAccess = 'direct' | 'proxy'
export type ContentClass = 'feature' | 'sports' | 'recap' | 'promo' | 'live' | 'archive' | 'unknown'
export type PrimaryKind = 'movie' | 'tv' | 'short_drama' | 'anime' | 'variety' | 'documentary' | 'other'
export type Confidence = 'high' | 'medium' | 'low'
export type ReleaseStatus = 'completed' | 'ongoing'

export type CanonicalMeta = {
  contentClass: ContentClass
  primaryKind: PrimaryKind
  secondaryKinds: PrimaryKind[]
  confidence: Confidence
  genres: string[]
  regions: string[]
  year?: number
  status?: ReleaseStatus
  partKey?: string
  normTitle: string
  fingerprint?: string
}

export type Source = {
  name: string
  kind: Kind
  url: string
  categories?: Partial<Record<Category, number>>
  access?: NetworkAccess
}
export type ManagedSource = Source & {
  kind: RemoteKind
  enabled: boolean
}
export type SourceTaxonomy = {
  url: string
  probedAt: number
  categories: Record<string, number[]>
  parents: Record<string, number>
  childrenByParent: Record<string, number[]>
}
export type SourceCheckResult = {
  url: string
  ok: boolean
  latencyMs: number
  error?: string
}
export type Episode = { name: string; url: string }
export type Line = { name: string; episodes: Episode[] }
export type ApiFilm = {
  key: string
  douban?: string
  hits?: number
  rating?: number
  updated?: string
  title: string
  subTitle?: string
  director?: string
  en?: string
  duration?: number
  typeId?: number
  parentTypeId?: number
  image: string
  backdrop?: string
  genre: string
  area?: string
  cast?: string
  tags?: string
  year: string
  releaseDate?: string
  summary: string
  note: string
  lines: Line[]
  canonical?: CanonicalMeta
}
export type Film = ApiFilm & {
  source: Source
  workId?: string
  alternatives?: Film[]
}
export type CatalogGroup = {
  id: string
  canonical: CanonicalMeta
  independentSources: number
  rating?: number
  releaseDate?: string
  score: number
  members: Film[]
}
export type Entry = { film: Film; line: number; ep: number; time: number; duration: number }
export type Job = {
  id: string
  groupKey: string
  groupTitle: string
  episodeName: string
  quality: string
  poster: string
  title: string
  url: string
  name: string
  status: 'queued' | 'running' | 'paused' | 'failed' | 'done'
  done: number
  total: number | null
  bytesDone: number
  bytesTotal: number | null
  rate?: number
  progressRate?: number
  etaSeconds?: number
  error: string
  createdAt: number
}
export type Prefs = {
  autoNext: boolean
  resume: boolean
  volume?: number
  speed: number
  remember: boolean
  rememberSearch?: boolean
  autoCheckUpdates?: boolean
  autoDownloadUpdates?: boolean
  skippedUpdateVersion?: string
}
export type Action =
  | { action: 'concurrency'; limit: number | null }
  | {
      action: 'add'
      url: string
      groupKey: string
      groupTitle: string
      episodeName: string
      quality: string
      poster: string
    }
  | { action: 'pause' | 'resume' | 'restart' | 'remove'; id: string }
  | { action: 'pause_group' | 'resume_group' | 'remove_group'; groupKey: string }
