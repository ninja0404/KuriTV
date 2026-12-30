import type { Film } from '@kuritv/core'
import {
  backupDataSchema,
  backupPayloadSchema,
  isoTimestampSchema,
  type BackupDataShape,
} from '@kuritv/core/schemas'

type DeviceRecords = Pick<BackupDataShape, 'history' | 'favorites'>

function deviceOnly(film: Film) {
  return film.source.kind === 'file'
}

function portableFilm(film: Film): Film {
  if (!film.alternatives?.some(deviceOnly)) return film
  const alternatives = film.alternatives.filter((item) => !deviceOnly(item))
  return { ...film, alternatives: alternatives.length ? alternatives : undefined }
}

function portable(data: BackupDataShape, current?: DeviceRecords): BackupDataShape {
  const localHistory = current?.history.filter((item) => deviceOnly(item.film)) ?? []
  const localFavorites = current?.favorites.filter(deviceOnly) ?? []
  return {
    prefs: data.prefs,
    history: data.history
      .filter((item) => !deviceOnly(item.film))
      .slice(0, Math.max(0, 90 - localHistory.length))
      .map((item) => ({ ...item, film: portableFilm(item.film) }))
      .concat(localHistory),
    favorites: data.favorites
      .filter((film) => !deviceOnly(film))
      .map(portableFilm)
      .concat(localFavorites),
    sources: data.sources,
  }
}

export function serializeBackup(data: BackupDataShape, exportedAt = new Date().toISOString()) {
  const parsed = backupDataSchema.safeParse(data)
  if (!parsed.success || !isoTimestampSchema.safeParse(exportedAt).success) {
    throw Error('当前配置或观看记录格式无效，无法导出')
  }
  return JSON.stringify({ version: 2, exportedAt, ...portable(parsed.data) }, null, 2)
}

export function parseBackup(raw: string, current?: DeviceRecords): BackupDataShape {
  let data: unknown
  try {
    data = JSON.parse(raw)
  } catch {
    throw Error('备份文件不是有效的 JSON')
  }
  if (
    data === null ||
    typeof data !== 'object' ||
    Array.isArray(data) ||
    (data as Record<string, unknown>).version !== 2
  ) {
    throw Error('不支持此备份版本')
  }
  const parsed = backupPayloadSchema.safeParse(data)
  if (!parsed.success) throw Error('备份文件格式无效')
  const { version: _version, exportedAt: _exportedAt, ...rest } = parsed.data
  return portable(rest, current)
}
