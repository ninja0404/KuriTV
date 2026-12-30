import { groupId } from './films'
import type { Film, Job } from './model'
import { episodeNumber } from './playback'
import { parseQualityHeight } from './quality'

export type DownloadLimit = number | null

export const defaultDownloadLimit = 3
export const maxDownloadLimit = 8
export const downloadLimitPresets: readonly DownloadLimit[] = [1, 2, 3, 4, 5, 6, 7, 8, null]

export function isValidDownloadLimit(value: unknown): value is DownloadLimit {
  return value === null || (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxDownloadLimit)
}

export type Samples = Map<string, { time: number; done: number; bytesDone: number }[]>

export type EstimatedBytesTotal = {
  value: number
  estimated: boolean
}

export type DownloadTarget = {
  groupKey: string
  groupTitle: string
  poster: string
}

export type DownloadPayload = DownloadTarget & {
  url: string
  episodeName: string
  quality: string
}

export type PendingJob = DownloadTarget & {
  id: string
  episodeName: string
  quality: string
  error?: string
  paused?: boolean
  createdAt: number
}

export type DownloadGroupStatus = 'running' | 'queued' | 'failed' | 'paused' | 'done'
export type DownloadFilter = 'all' | 'pending' | 'done'

export type DownloadItem<P extends PendingJob = PendingJob> =
  | { kind: 'job'; job: Job }
  | { kind: 'pending'; pending: P }

export type DownloadGroup<P extends PendingJob = PendingJob> = {
  groupKey: string
  groupTitle: string
  poster: string
  status: DownloadGroupStatus
  items: DownloadItem<P>[]
  jobs: Job[]
  pending: P[]
  totalCount: number
  doneCount: number
  runningCount: number
  queuedCount: number
  pausedCount: number
  failedCount: number
  preparingCount: number
  progress: number
  byteRate?: number
  bytesDone: number
  bytesTotal?: number
  qualities: string[]
  firstError: string
  latestAt: number
}

export type DownloadGroupStats = {
  groupCount: number
  pendingGroupCount: number
  doneGroupCount: number
  totalEpisodes: number
  doneEpisodes: number
}

export function downloadTarget(film: Film, group: Film[] = [film]): DownloadTarget {
  const base = group[0] ?? film
  return {
    groupKey: groupId(base),
    groupTitle: base.title,
    poster: [film, ...group].find((item) => /^https?:\/\//i.test(item.image))?.image ?? '',
  }
}

export function estimatedJobBytesTotal(job: Job): EstimatedBytesTotal | undefined {
  if (job.bytesTotal !== null && job.bytesTotal > 0) {
    return { value: job.bytesTotal, estimated: false }
  }
  if (job.name.endsWith('.hls') && job.total && job.total > 0 && job.done >= 3 && job.bytesDone > 0) {
    return {
      value: Math.max(job.bytesDone, Math.round((job.bytesDone / job.done) * job.total)),
      estimated: true,
    }
  }
  return undefined
}

export function downloadRates(samples: Samples, jobs: Job[], now: number) {
  const active = new Set(jobs.filter((j) => j.status === 'running').map((j) => j.id))
  for (const id of samples.keys()) if (!active.has(id)) samples.delete(id)
  return jobs.map((job) => {
    if (job.status !== 'running') return job
    const before = samples.get(job.id) ?? []
    const prev = before.at(-1)
    const regressed = prev !== undefined && (prev.done > job.done || prev.bytesDone > job.bytesDone)
    const recent = regressed ? [] : before.filter((s) => now - s.time <= 6000)
    recent.push({ time: now, done: job.done, bytesDone: job.bytesDone })
    samples.set(job.id, recent)
    const elapsed = now - recent[0].time
    if (elapsed < 1400) return job
    const rate = ((job.bytesDone - recent[0].bytesDone) * 1000) / elapsed
    const progressRate = ((job.done - recent[0].done) * 1000) / elapsed
    let etaSeconds: number | undefined
    if (progressRate > 0 && job.total && job.total > job.done) {
      etaSeconds = Math.ceil((job.total - job.done) / progressRate)
    } else if (rate > 0) {
      const est = estimatedJobBytesTotal(job)
      if (est && est.value > job.bytesDone) {
        etaSeconds = Math.ceil((est.value - job.bytesDone) / rate)
      }
    }
    return {
      ...job,
      rate,
      progressRate,
      ...(etaSeconds !== undefined ? { etaSeconds } : {}),
    }
  })
}

function itemMeta<P extends PendingJob>(item: DownloadItem<P>) {
  return item.kind === 'job'
    ? { name: item.job.episodeName, createdAt: item.job.createdAt, id: item.job.id }
    : { name: item.pending.episodeName, createdAt: item.pending.createdAt, id: item.pending.id }
}

export function compareDownloadItems<P extends PendingJob>(a: DownloadItem<P>, b: DownloadItem<P>): number {
  const left = itemMeta(a)
  const right = itemMeta(b)
  const aNum = left.name ? episodeNumber(left.name) : undefined
  const bNum = right.name ? episodeNumber(right.name) : undefined
  if (aNum !== undefined && bNum !== undefined && aNum !== bNum) return aNum - bNum
  if (aNum !== undefined && bNum === undefined) return -1
  if (aNum === undefined && bNum !== undefined) return 1
  if (left.name !== right.name) return left.name.localeCompare(right.name, 'zh-CN', { numeric: true })
  if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt
  return left.id.localeCompare(right.id)
}

function itemProgress<P extends PendingJob>(item: DownloadItem<P>): number {
  if (item.kind === 'pending') return 0
  const { job } = item
  if (job.status === 'done') return 1
  if (job.total && job.total > 0) return Math.min(1, Math.max(0, job.done / job.total))
  return 0
}

function groupStatus<P extends PendingJob>(jobs: Job[], pending: P[]): DownloadGroupStatus {
  if (jobs.some((j) => j.status === 'running')) return 'running'
  if (jobs.some((j) => j.status === 'queued') || pending.some((p) => !p.error && !p.paused)) return 'queued'
  if (jobs.some((j) => j.status === 'failed') || pending.some((p) => !!p.error)) return 'failed'
  if (jobs.some((j) => j.status === 'paused') || pending.some((p) => p.paused)) return 'paused'
  return 'done'
}

function qualityRank(label: string): number {
  return parseQualityHeight(label) ?? 0
}

export function groupDownloads<P extends PendingJob>(
  jobs: readonly Job[],
  pending: readonly P[] = [],
): DownloadGroup<P>[] {
  const buckets = new Map<
    string,
    { groupTitle: string; poster: string; jobs: Job[]; pending: P[]; latestAt: number }
  >()
  function upsertBucket(item: DownloadTarget & { createdAt: number }) {
    let bucket = buckets.get(item.groupKey)
    if (!bucket) {
      bucket = {
        groupTitle: item.groupTitle,
        poster: item.poster,
        jobs: [],
        pending: [],
        latestAt: item.createdAt,
      }
      buckets.set(item.groupKey, bucket)
    } else {
      if (!bucket.poster && item.poster) bucket.poster = item.poster
      if (item.createdAt > bucket.latestAt) {
        bucket.latestAt = item.createdAt
        if (item.groupTitle) bucket.groupTitle = item.groupTitle
      }
    }
    return bucket
  }
  for (const job of jobs) upsertBucket(job).jobs.push(job)
  for (const item of pending) upsertBucket(item).pending.push(item)

  const groups: DownloadGroup<P>[] = []
  for (const [groupKey, bucket] of buckets) {
    const items: DownloadItem<P>[] = [
      ...bucket.jobs.map((job): DownloadItem<P> => ({ kind: 'job', job })),
      ...bucket.pending.map((p): DownloadItem<P> => ({ kind: 'pending', pending: p })),
    ].sort(compareDownloadItems)

    const sortedJobs = items
      .filter((item): item is { kind: 'job'; job: Job } => item.kind === 'job')
      .map((item) => item.job)
    const sortedPending = items
      .filter((item): item is { kind: 'pending'; pending: P } => item.kind === 'pending')
      .map((item) => item.pending)

    let doneCount = 0
    let runningCount = 0
    let queuedCount = 0
    let pausedCount = 0
    let failedCount = 0
    let preparingCount = 0
    let byteRate = 0
    let hasByteRate = false
    let bytesDone = 0
    let bytesTotal = 0
    let allExactTotals = sortedJobs.length > 0 && sortedPending.length === 0
    const qualitySet = new Set<string>()

    for (const job of sortedJobs) {
      if (job.quality) qualitySet.add(job.quality)
      bytesDone += job.bytesDone
      if (job.bytesTotal !== null && job.bytesTotal > 0) {
        bytesTotal += job.bytesTotal
      } else {
        allExactTotals = false
      }
      if (job.status === 'done') doneCount++
      else if (job.status === 'running') {
        runningCount++
        if (job.rate !== undefined && job.rate > 0) {
          byteRate += job.rate
          hasByteRate = true
        }
      } else if (job.status === 'queued') queuedCount++
      else if (job.status === 'paused') pausedCount++
      else if (job.status === 'failed') failedCount++
    }
    for (const item of sortedPending) {
      if (item.quality) qualitySet.add(item.quality)
      if (item.error) failedCount++
      else if (item.paused) pausedCount++
      else preparingCount++
    }

    const totalCount = items.length
    const progress = totalCount
      ? items.reduce((sum, item) => sum + itemProgress(item), 0) / totalCount
      : 0
    const qualities = [...qualitySet].sort((a, b) => qualityRank(b) - qualityRank(a) || a.localeCompare(b))
    let firstError = ''
    for (const item of items) {
      const err = item.kind === 'job' ? item.job.error : (item.pending.error ?? '')
      if (err) {
        firstError = err
        break
      }
    }

    groups.push({
      groupKey,
      groupTitle: bucket.groupTitle,
      poster: bucket.poster,
      status: groupStatus(sortedJobs, sortedPending),
      items,
      jobs: sortedJobs,
      pending: sortedPending,
      totalCount,
      doneCount,
      runningCount,
      queuedCount,
      pausedCount,
      failedCount,
      preparingCount,
      progress,
      byteRate: hasByteRate ? byteRate : undefined,
      bytesDone,
      bytesTotal: allExactTotals ? bytesTotal : undefined,
      qualities,
      firstError,
      latestAt: bucket.latestAt,
    })
  }

  return groups.sort((a, b) => b.latestAt - a.latestAt || a.groupKey.localeCompare(b.groupKey))
}

export function filterDownloadGroups<P extends PendingJob>(
  groups: readonly DownloadGroup<P>[],
  filter: DownloadFilter,
): DownloadGroup<P>[] {
  if (filter === 'all') return [...groups]
  if (filter === 'done') return groups.filter((group) => group.status === 'done')
  return groups.filter((group) => group.status !== 'done')
}

export function downloadGroupStats<P extends PendingJob>(
  groups: readonly DownloadGroup<P>[],
): DownloadGroupStats {
  let doneGroupCount = 0
  let totalEpisodes = 0
  let doneEpisodes = 0
  for (const group of groups) {
    if (group.status === 'done') doneGroupCount++
    totalEpisodes += group.totalCount
    doneEpisodes += group.doneCount
  }
  return {
    groupCount: groups.length,
    pendingGroupCount: groups.length - doneGroupCount,
    doneGroupCount,
    totalEpisodes,
    doneEpisodes,
  }
}
