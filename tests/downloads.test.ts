import { multiQualityFilm } from './fixtures/films'
import { describe, expect, it } from 'vitest'
import {
  downloadGroupStats,
  downloadRates,
  downloadTarget,
  estimatedJobBytesTotal,
  filterDownloadGroups,
  groupDownloads,
  type PendingJob,
} from '../packages/core/src/downloads'
import { groupId } from '../packages/core/src/films'
import { bytes } from '../packages/core/src/format'
import type { Job } from '../packages/core/src/model'
import { defaultSources, toSource } from '../packages/core/src/sources'

function makeJob(overrides: Partial<Job> & Pick<Job, 'id' | 'groupKey' | 'groupTitle'>): Job {
  const episodeName = overrides.episodeName ?? ''
  const quality = overrides.quality ?? '1080P'
  const done = overrides.done ?? 0
  const total = overrides.total !== undefined ? overrides.total : 100
  const hls = (overrides.name ?? `${overrides.id}.mp4`).endsWith('.hls')
  return {
    episodeName,
    quality,
    poster: '',
    title: [overrides.groupTitle, episodeName, quality].filter(Boolean).join(' · '),
    url: `https://cdn.example.org/${overrides.id}.mp4`,
    name: `${overrides.id}.mp4`,
    status: 'queued',
    done,
    total,
    bytesDone: overrides.bytesDone ?? (hls ? 0 : done),
    bytesTotal: overrides.bytesTotal !== undefined ? overrides.bytesTotal : hls ? null : total,
    error: '',
    createdAt: 1000,
    ...overrides,
  }
}

describe('下载分组聚合', () => {
  it('按 groupKey 归类影片、补齐海报并按自然集数排序（第01集 → 第12集）', () => {
    const jobs: Job[] = [
      makeJob({ id: 'j10', groupKey: 'zombie|2022', groupTitle: '僵尸校园', episodeName: '第10集', createdAt: 110 }),
      makeJob({ id: 'j2', groupKey: 'zombie|2022', groupTitle: '僵尸校园', episodeName: '第02集', poster: 'https://cdn.example.org/z.jpg', createdAt: 102 }),
      makeJob({ id: 'j12', groupKey: 'zombie|2022', groupTitle: '僵尸校园', episodeName: '第12集', createdAt: 112 }),
      makeJob({ id: 'j1', groupKey: 'zombie|2022', groupTitle: '僵尸校园', episodeName: '第01集', createdAt: 101 }),
      makeJob({ id: 'j-sp', groupKey: 'zombie|2022', groupTitle: '僵尸校园', episodeName: '番外篇', createdAt: 120 }),
    ]
    const pending: PendingJob[] = [
      {
        id: 'p3',
        groupKey: 'zombie|2022',
        groupTitle: '僵尸校园',
        episodeName: '第03集',
        quality: '1080P',
        poster: '',
        createdAt: 103,
      },
    ]

    const groups = groupDownloads(jobs, pending)
    expect(groups).toHaveLength(1)
    const [group] = groups
    expect(group.poster).toBe('https://cdn.example.org/z.jpg')
    expect(group.totalCount).toBe(6)
    expect(group.items.map((item) => (item.kind === 'job' ? item.job.episodeName : item.pending.episodeName))).toEqual([
      '第01集',
      '第02集',
      '第03集',
      '第10集',
      '第12集',
      '番外篇',
    ])
  })

  it('严格遵循状态优先级 running > queued > failed > paused > done 并统一按字节汇总速率与体积', () => {
    const runningGroup = groupDownloads([
      makeJob({ id: 'r1', groupKey: 'g1', groupTitle: '剧1', episodeName: '第01集', status: 'done', done: 100, total: 100, bytesDone: 1024, bytesTotal: 1024 }),
      makeJob({ id: 'r2', groupKey: 'g1', groupTitle: '剧1', episodeName: '第02集', status: 'running', done: 50, total: 100, bytesDone: 512, bytesTotal: 1024, rate: 2048 }),
      makeJob({ id: 'r3', groupKey: 'g1', groupTitle: '剧1', episodeName: '第03集', status: 'failed', done: 0, total: 100, bytesDone: 0, bytesTotal: 1024, error: '超时' }),
      makeJob({ id: 'r4', groupKey: 'g1', groupTitle: '剧1', episodeName: '第04集', status: 'running', name: 'r4.hls', done: 25, total: 50, bytesDone: 4096, bytesTotal: null, rate: 3072 }),
    ])[0]
    expect(runningGroup.status).toBe('running')
    expect(runningGroup.doneCount).toBe(1)
    expect(runningGroup.failedCount).toBe(1)
    expect(runningGroup.progress).toBeCloseTo((1 + 0.5 + 0 + 0.5) / 4)
    expect(runningGroup.byteRate).toBe(5120)
    expect(runningGroup.bytesDone).toBe(5632)
    expect(runningGroup.bytesTotal).toBeUndefined()
    expect(runningGroup.firstError).toBe('超时')

    const queuedGroup = groupDownloads(
      [makeJob({ id: 'q1', groupKey: 'g2', groupTitle: '剧2', status: 'failed', error: '失败' })],
      [{ id: 'pq', groupKey: 'g2', groupTitle: '剧2', episodeName: '第02集', quality: '', poster: '', createdAt: 2000 }],
    )[0]
    expect(queuedGroup.status).toBe('queued')
    expect(queuedGroup.preparingCount).toBe(1)

    const failedGroup = groupDownloads([
      makeJob({ id: 'f1', groupKey: 'g3', groupTitle: '剧3', status: 'paused', done: 50, total: 100 }),
      makeJob({ id: 'f2', groupKey: 'g3', groupTitle: '剧3', status: 'failed', done: 0, total: 100, error: '404' }),
    ])[0]
    expect(failedGroup.status).toBe('failed')

    const pausedGroup = groupDownloads([
      makeJob({ id: 'p1', groupKey: 'g4', groupTitle: '剧4', status: 'done', done: 100, total: 100 }),
      makeJob({ id: 'p2', groupKey: 'g4', groupTitle: '剧4', status: 'paused', done: 40, total: 100 }),
    ])[0]
    expect(pausedGroup.status).toBe('paused')
    expect(pausedGroup.progress).toBeCloseTo(0.7)

    const doneGroup = groupDownloads([
      makeJob({ id: 'd1', groupKey: 'g5', groupTitle: '剧5', episodeName: '第01集', name: 'd1.hls', status: 'done', done: 100, total: 100, bytesDone: 600_000_000, bytesTotal: 600_000_000 }),
      makeJob({ id: 'd2', groupKey: 'g5', groupTitle: '剧5', episodeName: '第02集', name: 'd2.hls', status: 'done', done: 120, total: 120, bytesDone: 700_000_000, bytesTotal: 700_000_000 }),
    ])[0]
    expect(doneGroup.status).toBe('done')
    expect(doneGroup.progress).toBe(1)
    expect(doneGroup.bytesDone).toBe(1_300_000_000)
    expect(doneGroup.bytesTotal).toBe(1_300_000_000)
  })

  it('暂停准备中的分集后不再计入排队，允许部分完成的剧集恢复准备', () => {
    const target = { groupKey: 'series', groupTitle: '测试剧', poster: '' }
    const ready = makeJob({ ...target, id: '1', status: 'done' })
    const pending = { ...target, id: '2', episodeName: '第02集', quality: '', createdAt: 1000, paused: true }
    expect(groupDownloads([], [pending])[0]).toMatchObject({
      status: 'paused', pausedCount: 1, preparingCount: 0,
    })
    expect(groupDownloads([ready], [pending])[0]).toMatchObject({
      status: 'paused', pausedCount: 1, preparingCount: 0, doneCount: 1, totalCount: 2,
    })
    expect(groupDownloads([ready], [{ ...pending, paused: false }])[0]).toMatchObject({
      status: 'queued', pausedCount: 0, preparingCount: 1,
    })
  })

  it('estimatedJobBytesTotal 优先返回精确体积，HLS 满 3 片才估算总大小', () => {
    const exactHttp = makeJob({ id: 'e1', groupKey: 'g', groupTitle: '片', bytesDone: 1024, bytesTotal: 4096 })
    expect(estimatedJobBytesTotal(exactHttp)).toEqual({ value: 4096, estimated: false })

    const exactHlsDone = makeJob({ id: 'e2', groupKey: 'g', groupTitle: '片', name: 'e2.hls', status: 'done', done: 10, total: 10, bytesDone: 5000, bytesTotal: 5000 })
    expect(estimatedJobBytesTotal(exactHlsDone)).toEqual({ value: 5000, estimated: false })

    const hlsEarly = makeJob({ id: 'e3', groupKey: 'g', groupTitle: '片', name: 'e3.hls', status: 'running', done: 2, total: 100, bytesDone: 2_400_000, bytesTotal: null })
    expect(estimatedJobBytesTotal(hlsEarly)).toBeUndefined()

    const hlsReady = makeJob({ id: 'e4', groupKey: 'g', groupTitle: '片', name: 'e4.hls', status: 'running', done: 3, total: 100, bytesDone: 3_600_000, bytesTotal: null })
    expect(estimatedJobBytesTotal(hlsReady)).toEqual({ value: 120_000_000, estimated: true })

    const unknownHttp = makeJob({ id: 'e5', groupKey: 'g', groupTitle: '片', status: 'running', done: 500, total: null, bytesDone: 500, bytesTotal: null })
    expect(estimatedJobBytesTotal(unknownHttp)).toBeUndefined()
  })

  it('downloadRates 对 HLS 同时计算真实字节速率、分片进度速率与精准 ETA，且字节单位使用 B/KB/MB/GB', () => {
    const samples = new Map()
    const base = makeJob({ id: 'hls1', groupKey: 'g', groupTitle: '剧', name: 'hls1.hls', status: 'running', done: 2, total: 10, bytesDone: 2 * 1048576, bytesTotal: null })
    expect(downloadRates(samples, [base], 1000)[0].rate).toBeUndefined()

    const [rated] = downloadRates(samples, [{ ...base, done: 4, bytesDone: 6 * 1048576 }], 3000)
    expect(rated.rate).toBeCloseTo(2 * 1048576)
    expect(rated.progressRate).toBeCloseTo(1)
    expect(rated.etaSeconds).toBe(6)

    const [midSegment] = downloadRates(samples, [{ ...base, done: 4, bytesDone: 10 * 1048576 }], 10000)
    expect(midSegment.rate).toBeUndefined()
    const [midSegmentRated] = downloadRates(samples, [{ ...base, done: 4, bytesDone: 14 * 1048576 }], 12000)
    expect(midSegmentRated.rate).toBeCloseTo(2 * 1048576)
    expect(midSegmentRated.progressRate).toBe(0)
    expect(midSegmentRated.etaSeconds).toBeGreaterThan(0)

    expect(bytes(512)).toBe('512 B')
    expect(bytes(1536)).toBe('1.5 KB')
    expect(bytes(1048576 * 2.5)).toBe('2.5 MB')
    expect(bytes(1073741824 * 1.25)).toBe('1.25 GB')
  })

  it('按影片分组过滤与统计数量和总集数', () => {
    const groups = groupDownloads([
      makeJob({ id: 'a1', groupKey: 'a', groupTitle: '已完成剧', episodeName: '第01集', status: 'done', createdAt: 100 }),
      makeJob({ id: 'a2', groupKey: 'a', groupTitle: '已完成剧', episodeName: '第02集', status: 'done', createdAt: 101 }),
      makeJob({ id: 'b1', groupKey: 'b', groupTitle: '进行中剧', episodeName: '第01集', status: 'done', createdAt: 200 }),
      makeJob({ id: 'b2', groupKey: 'b', groupTitle: '进行中剧', episodeName: '第02集', status: 'running', createdAt: 201 }),
    ])
    expect(groups.map((g) => g.groupKey)).toEqual(['b', 'a'])
    expect(filterDownloadGroups(groups, 'all')).toHaveLength(2)
    expect(filterDownloadGroups(groups, 'pending').map((g) => g.groupKey)).toEqual(['b'])
    expect(filterDownloadGroups(groups, 'done').map((g) => g.groupKey)).toEqual(['a'])
    expect(downloadGroupStats(groups)).toEqual({
      groupCount: 2,
      pendingGroupCount: 1,
      doneGroupCount: 1,
      totalEpisodes: 4,
      doneEpisodes: 3,
    })
  })

  it('downloadTarget 为同片多源生成统一 groupKey 并回退非空海报', () => {
    const primary = {
      ...multiQualityFilm,
      canonical: undefined,
      source: toSource(defaultSources[0]),
      title: '僵尸校园',
      year: '2022',
      image: '',
    }
    const backup = {
      ...primary,
      source: toSource(defaultSources[1]),
      image: 'https://cdn.example.org/poster.webp',
    }
    expect(downloadTarget(primary, [primary, backup])).toEqual({
      groupKey: groupId(primary),
      groupTitle: '僵尸校园',
      poster: 'https://cdn.example.org/poster.webp',
    })
    expect(downloadTarget(backup, [primary, backup])).toEqual({
      groupKey: groupId(primary),
      groupTitle: '僵尸校园',
      poster: 'https://cdn.example.org/poster.webp',
    })
  })
})
