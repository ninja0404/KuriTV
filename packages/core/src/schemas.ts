import { z } from 'zod'
import { extraCategories, types, type Category } from './categories'
import { isReleaseDate } from './films'
import { speeds } from './playback'
import { isLocalSourceKind, requiresLineResolutionKind } from './sources'
import type {
  CanonicalMeta,
  CatalogGroup,
  Confidence,
  ContentClass,
  Entry,
  Episode,
  Film,
  Kind,
  Line,
  ManagedSource,
  NetworkAccess,
  Prefs,
  PrimaryKind,
  ReleaseStatus,
  RemoteKind,
  Source,
  SourceTaxonomy,
} from './model'

const allCategories = [...Object.values(types).flat(), ...extraCategories] as Category[]
const categorySet = new Set<string>(allCategories)
const remoteKindValues = ['cms', 'm3u', 'archive', 'nasa'] as const satisfies readonly RemoteKind[]
const kindValues = [
  ...remoteKindValues,
  'studio',
  'file',
  'link',
] as const satisfies readonly Kind[]
const networkAccessValues = ['direct', 'proxy'] as const satisfies readonly NetworkAccess[]
const contentClassValues = [
  'feature',
  'sports',
  'recap',
  'promo',
  'live',
  'archive',
  'unknown',
] as const satisfies readonly ContentClass[]
const primaryKindValues = [
  'movie',
  'tv',
  'short_drama',
  'anime',
  'variety',
  'documentary',
  'other',
] as const satisfies readonly PrimaryKind[]
const confidenceValues = ['high', 'medium', 'low'] as const satisfies readonly Confidence[]
const releaseStatusValues = ['completed', 'ongoing'] as const satisfies readonly ReleaseStatus[]
const deviceAddressPattern = /^(?:local|blob):\S+$/i
const builtinArtPattern = /^\/art\/[\w-]+\.webp$/
const doubanPattern = /^[1-9]\d*$/

const nonEmptyText = z.string().refine((value) => value.trim().length > 0)
const nonnegativeNumber = z.number().min(0)
const safeIndex = z.int().min(0)

export function isRemoteUrl(value: string): boolean {
  if (!value.trim() || !/^https?:\/\//i.test(value)) return false
  try {
    const url = new URL(value)
    return !!url.hostname && !url.username && !url.password
  } catch {
    return false
  }
}

export const remoteUrlSchema = z.string().refine(isRemoteUrl)

export const isoTimestampSchema = z
  .string()
  .refine(
    (value) =>
      value.trim().length > 0 &&
      Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString() === value,
  )

export const episodeSchema: z.ZodType<Episode> = z.strictObject({
  name: nonEmptyText,
  url: nonEmptyText,
})

export const lineSchema: z.ZodType<Line> = z.strictObject({
  name: nonEmptyText,
  episodes: z.array(episodeSchema).min(1),
})

const categoriesMapSchema = z.record(z.string(), z.int().positive()).superRefine((value, ctx) => {
  for (const key of Object.keys(value)) {
    if (!categorySet.has(key)) {
      ctx.addIssue({ code: 'custom', path: [key], message: 'Unknown category' })
    }
  }
})

export const networkAccessSchema = z.enum(networkAccessValues)

export const sourceSchema: z.ZodType<Source> = z
  .strictObject({
    name: nonEmptyText,
    kind: z.enum(kindValues),
    url: z.string(),
    categories: categoriesMapSchema.optional(),
    access: networkAccessSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.categories !== undefined && value.kind !== 'cms') {
      ctx.addIssue({ code: 'custom', path: ['categories'], message: 'Categories require cms source' })
    }
    if (isLocalSourceKind(value.kind)) {
      if (value.url !== '') {
        ctx.addIssue({ code: 'custom', path: ['url'], message: 'Local source URL must be empty' })
      }
      if (value.access !== undefined) {
        ctx.addIssue({ code: 'custom', path: ['access'], message: 'Local source cannot define network access' })
      }
    } else if (!isRemoteUrl(value.url)) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: 'Invalid remote source URL' })
    }
  }) as z.ZodType<Source>

export const managedSourceSchema: z.ZodType<ManagedSource> = z
  .strictObject({
    name: nonEmptyText,
    kind: z.enum(remoteKindValues),
    url: remoteUrlSchema,
    categories: categoriesMapSchema.optional(),
    access: networkAccessSchema.optional(),
    enabled: z.boolean(),
  })
  .superRefine((value, ctx) => {
    if (value.categories !== undefined && value.kind !== 'cms') {
      ctx.addIssue({ code: 'custom', path: ['categories'], message: 'Categories require cms source' })
    }
  }) as z.ZodType<ManagedSource>

export const contentClassSchema = z.enum(contentClassValues)
export const primaryKindSchema = z.enum(primaryKindValues)
export const confidenceSchema = z.enum(confidenceValues)
export const releaseStatusSchema = z.enum(releaseStatusValues)

export const canonicalMetaSchema: z.ZodType<CanonicalMeta> = z.strictObject({
  contentClass: contentClassSchema,
  primaryKind: primaryKindSchema,
  secondaryKinds: z.array(primaryKindSchema),
  confidence: confidenceSchema,
  genres: z.array(z.string()),
  regions: z.array(z.string()),
  year: z.int().min(1888).max(2100).optional(),
  status: releaseStatusSchema.optional(),
  partKey: z.string().optional(),
  normTitle: z.string(),
  fingerprint: z.string().optional(),
})

export const sourceTaxonomySchema: z.ZodType<SourceTaxonomy> = z.strictObject({
  url: remoteUrlSchema,
  probedAt: nonnegativeNumber,
  categories: z.record(z.string(), z.array(z.int().positive())),
  parents: z.record(z.string(), z.int().positive()),
  childrenByParent: z.record(z.string(), z.array(z.int().positive())),
})

const baseFilmShape = {
  key: nonEmptyText,
  workId: nonEmptyText.optional(),
  title: nonEmptyText,
  subTitle: z.string().optional(),
  director: z.string().optional(),
  image: z.string().refine((value) => value === '' || isRemoteUrl(value) || builtinArtPattern.test(value)),
  backdrop: remoteUrlSchema.optional(),
  genre: z.string(),
  year: z.string(),
  releaseDate: z.string().refine(isReleaseDate).optional(),
  summary: z.string(),
  note: z.string(),
  lines: z.array(lineSchema),
  source: sourceSchema,
  douban: z.string().regex(doubanPattern).optional(),
  hits: safeIndex.optional(),
  rating: z.number().min(0).max(10).optional(),
  updated: z.string().optional(),
  area: z.string().optional(),
  cast: z.string().optional(),
  tags: z.string().optional(),
  en: z.string().optional(),
  duration: nonnegativeNumber.optional(),
  typeId: safeIndex.optional(),
  parentTypeId: safeIndex.optional(),
  canonical: canonicalMetaSchema.optional(),
}

function validateFilmContext(value: Omit<Film, 'alternatives'>, ctx: z.RefinementCtx) {
  const local = value.source.kind === 'file'
  if (!local && deviceAddressPattern.test(value.key)) {
    ctx.addIssue({ code: 'custom', path: ['key'], message: 'Non-file film cannot use device address key' })
  }
  if (!value.lines.length && !requiresLineResolutionKind(value.source.kind)) {
    ctx.addIssue({ code: 'custom', path: ['lines'], message: 'Film requires playable lines' })
  }
  for (let i = 0; i < value.lines.length; i++) {
    const episodes = value.lines[i].episodes
    for (let j = 0; j < episodes.length; j++) {
      const url = episodes[j].url
      const ok = local ? deviceAddressPattern.test(url) : isRemoteUrl(url)
      if (!ok) {
        ctx.addIssue({
          code: 'custom',
          path: ['lines', i, 'episodes', j, 'url'],
          message: 'Invalid episode URL for source kind',
        })
      }
    }
  }
}

const alternativeFilmSchema: z.ZodType<Film> = z.strictObject(baseFilmShape).superRefine(validateFilmContext)

export const filmSchema: z.ZodType<Film> = z
  .strictObject({
    ...baseFilmShape,
    alternatives: z.array(alternativeFilmSchema).optional(),
  })
  .superRefine(validateFilmContext)

export const catalogGroupSchema: z.ZodType<CatalogGroup> = z.strictObject({
  id: nonEmptyText,
  canonical: canonicalMetaSchema,
  independentSources: safeIndex,
  rating: z.number().min(0).max(10).optional(),
  releaseDate: z.string().refine(isReleaseDate).optional(),
  score: z.number(),
  members: z.array(filmSchema).min(1),
})

export const entrySchema: z.ZodType<Entry> = z
  .strictObject({
    film: filmSchema,
    line: safeIndex,
    ep: safeIndex,
    time: nonnegativeNumber,
    duration: nonnegativeNumber,
  })
  .superRefine((value, ctx) => {
    if (!value.film.lines[value.line]?.episodes[value.ep]) {
      ctx.addIssue({ code: 'custom', path: ['ep'], message: 'Episode index out of bounds' })
    }
    if (value.time > value.duration) {
      ctx.addIssue({ code: 'custom', path: ['time'], message: 'Playback time exceeds duration' })
    }
  })

export const prefsSchema: z.ZodType<Prefs> = z.strictObject({
  autoNext: z.boolean(),
  resume: z.boolean(),
  remember: z.boolean(),
  rememberSearch: z.boolean().optional(),
  speed: z.number().refine((value) => speeds.includes(value)),
  volume: z.number().min(0).max(1).optional(),
  autoCheckUpdates: z.boolean().optional(),
  autoDownloadUpdates: z.boolean().optional(),
  skippedUpdateVersion: nonEmptyText.optional(),
})

export type BackupDataShape = {
  prefs: Prefs
  history: Entry[]
  favorites: Film[]
  sources: ManagedSource[]
}

export type BackupPayload = BackupDataShape & {
  version: 2
  exportedAt: string
}

const backupDataFields = {
  prefs: prefsSchema,
  history: z.array(entrySchema),
  favorites: z.array(filmSchema),
  sources: z.array(managedSourceSchema),
}

function validateBackupCollections(value: BackupDataShape, ctx: z.RefinementCtx) {
  const urls = new Set<string>()
  for (let i = 0; i < value.sources.length; i++) {
    const item = value.sources[i]
    const parsed = new URL(item.url)
    parsed.hash = ''
    const normalized = parsed.href
    if (urls.has(normalized)) {
      ctx.addIssue({
        code: 'custom',
        path: ['sources', i, 'url'],
        message: 'Duplicate source URL',
      })
    }
    urls.add(normalized)
  }
}

export const backupDataSchema: z.ZodType<BackupDataShape> = z
  .strictObject(backupDataFields)
  .superRefine(validateBackupCollections)

export const backupPayloadSchema: z.ZodType<BackupPayload> = z
  .strictObject({
    version: z.literal(2),
    exportedAt: isoTimestampSchema,
    ...backupDataFields,
  })
  .superRefine(validateBackupCollections)
