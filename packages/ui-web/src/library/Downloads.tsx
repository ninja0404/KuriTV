import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as motion from 'motion/react-m'
import { ChevronRight, Download, FolderOpen, Pause, Play, RefreshCw, Trash2, X } from 'lucide-react'
import {
  bytes,
  clock,
  downloadGroupStats,
  estimatedJobBytesTotal,
  external,
  localMediaUrl,
  filterDownloadGroups,
  groupDownloads,
  readable,
  type Action,
  type DownloadFilter,
  type DownloadGroup,
  type Entry,
  type Film,
  type Job,
} from '@kuritv/core'
import { Choices, ConfirmDialog, Empty, Icon } from '../components'
import { Artwork } from '../films'
import { cn } from '../lib/cn'
import { appleSpring } from '../lib/motion'
import { useRuntime } from '../runtime'
import type { PendingDownload, useDownloads } from './useDownloads'

const states = {
  queued: '排队中',
  running: '下载中',
  paused: '已暂停',
  failed: '下载失败',
  done: '已完成',
} as const

type Group = DownloadGroup<PendingDownload>

function posterFilm(title: string, poster: string): Film {
  return {
    ...external(title, [], 'file', title),
    image: poster,
  }
}

function isSeriesGroup(group: Group) {
  return (
    group.totalCount > 1 ||
    group.items.some((item) =>
      item.kind === 'job' ? item.job.episodeName.length > 0 : item.pending.episodeName.length > 0,
    )
  )
}

function formatRate(byteRate?: number) {
  return byteRate !== undefined && byteRate > 0 ? bytes(byteRate) + '/s' : ''
}

function formatJobProgress(job: Job, includeEta = false) {
  if (job.status === 'done') {
    const size = job.bytesTotal ?? job.bytesDone
    return size > 0 ? bytes(size) : ''
  }
  const parts: string[] = []
  const total = estimatedJobBytesTotal(job)
  const pct = job.total && job.total > 0 ? Math.min(100, Math.floor((job.done / job.total) * 100)) : undefined
  if (total) {
    const totalText = total.estimated ? '约 ' + bytes(total.value) : bytes(total.value)
    parts.push(`${bytes(job.bytesDone)} / ${totalText}`)
  } else if (job.bytesDone > 0 || job.status === 'running' || job.status === 'paused') {
    parts.push(bytes(job.bytesDone))
  }
  if (pct !== undefined && (job.status !== 'queued' || job.bytesDone > 0 || total !== undefined)) {
    parts.push(`${pct}%`)
  }
  if (job.status === 'running') {
    const rate = formatRate(job.rate)
    if (rate) parts.push(rate)
    if (includeEta && job.etaSeconds && job.etaSeconds > 0) {
      parts.push(`约剩 ${clock(job.etaSeconds)}`)
    }
  }
  return parts.join(' · ')
}

function coverBadge(group: Group) {
  return group.status === 'done' ? `${group.totalCount} 集` : `${group.doneCount}/${group.totalCount} 集`
}

function isIndeterminateGroup(group: Group) {
  if (group.status === 'done' || group.progress > 0) return false
  return group.runningCount > 0 || (group.jobs.length === 0 && group.preparingCount > 0)
}

function groupSummary(group: Group): { label: string; detail: string } {
  const series = isSeriesGroup(group)
  const rate = formatRate(group.byteRate)
  if (!series && group.jobs.length === 1 && group.pending.length === 0) {
    const [job] = group.jobs
    return { label: states[job.status], detail: formatJobProgress(job, false) }
  }
  if (!series && group.jobs.length === 0 && group.pending.length === 1) {
    const [item] = group.pending
    return {
      label: item.error ? '准备失败' : item.paused ? '已暂停' : '正在准备',
      detail: item.error || item.paused ? '' : '等待加入队列',
    }
  }
  if (group.status === 'running') {
    const parts = [`${group.doneCount}/${group.totalCount} 集`]
    if (rate) parts.push(rate)
    else if (group.bytesDone > 0) parts.push(`已下 ${bytes(group.bytesDone)}`)
    return { label: '下载中', detail: parts.join(' · ') }
  }
  if (group.status === 'queued') {
    const preparingOnly = group.jobs.length === 0 && group.preparingCount > 0
    const parts = [preparingOnly ? `${group.totalCount} 集` : `${group.doneCount}/${group.totalCount} 集`]
    if (!preparingOnly && group.bytesDone > 0) parts.push(`已下 ${bytes(group.bytesDone)}`)
    return {
      label: preparingOnly ? '正在准备' : '排队中',
      detail: parts.join(' · '),
    }
  }
  if (group.status === 'failed') {
    return {
      label: `失败 ${group.failedCount} 集`,
      detail:
        group.doneCount > 0
          ? `已完成 ${group.doneCount}/${group.totalCount} 集`
          : `共 ${group.totalCount} 集`,
    }
  }
  if (group.status === 'paused') {
    const parts = [`${group.doneCount}/${group.totalCount} 集`]
    if (group.bytesDone > 0) parts.push(`已下 ${bytes(group.bytesDone)}`)
    return {
      label: '已暂停',
      detail: parts.join(' · '),
    }
  }
  const doneParts = [`${group.totalCount} 集`]
  const totalBytes = group.bytesTotal ?? (group.bytesDone > 0 ? group.bytesDone : undefined)
  if (totalBytes !== undefined && totalBytes > 0) doneParts.push(bytes(totalBytes))
  return {
    label: '已完成',
    detail: doneParts.join(' · '),
  }
}

function buildOfflineFilm(group: Group, startJob?: Job): { film: Film; entry?: Entry } | undefined {
  const doneJobs = group.jobs.filter((job) => job.status === 'done')
  if (!doneJobs.length) return
  const episodes = doneJobs.map((job) => ({
    name: job.episodeName || '离线',
    url: localMediaUrl(job.id, job.name),
  }))
  const film: Film = {
    ...external(group.groupTitle, episodes, 'file'),
    image: group.poster,
  }
  if (!startJob || doneJobs.length === 1) return { film }
  const ep = doneJobs.findIndex((job) => job.id === startJob.id)
  if (ep < 0) return { film }
  return { film, entry: { film, line: 0, ep, time: 0, duration: 0 } }
}

export function Downloads({
  restoring,
  restoreError,
  jobs,
  pending,
  retry,
  pauseGroup,
  resumeGroup,
  removePending,
  removePendingGroup,
  selectedGroupKey,
  onSelectGroup,
  browse,
  act,
  play,
  notify,
}: Omit<ReturnType<typeof useDownloads>, 'prepare' | 'busy' | 'downloads' | 'downloadLimit'> & {
  selectedGroupKey: string | null
  onSelectGroup: (key: string | null) => void
  browse: () => void
  act: (a: Action) => void
  play: (f: Film, entry?: Entry) => void
  notify: (s: string) => void
}) {
  const { platform } = useRuntime()
  const rootRef = useRef<HTMLDivElement>(null)
  const [remove, setRemove] = useState<Job>()
  const [restart, setRestart] = useState<Job>()
  const [removeGroupTarget, setRemoveGroupTarget] = useState<Group>()
  const [filter, setFilter] = useState<DownloadFilter>('all')

  const origin = useRef<{ top: number; focus: boolean; key: string } | null>(null)
  useLayoutEffect(() => {
    const root = rootRef.current
    const scroll = root?.closest<HTMLElement>('.scroll')
    if (!root || !scroll) return
    if (selectedGroupKey) {
      scroll.scrollTop = 0
      if (origin.current?.focus) root.querySelector('h1')?.focus({ preventScroll: true })
    } else if (origin.current) {
      const { top, focus, key } = origin.current
      scroll.scrollTop = top
      if (focus)
        root
          .querySelector<HTMLButtonElement>('[data-download-key="' + CSS.escape(key) + '"]')
          ?.focus({ preventScroll: true })
      origin.current = null
    }
  }, [selectedGroupKey])

  const groups = useMemo(() => groupDownloads(jobs, pending), [jobs, pending])
  const stats = useMemo(() => downloadGroupStats(groups), [groups])
  const visibleGroups = useMemo(() => filterDownloadGroups(groups, filter), [groups, filter])
  const selectedGroup = useMemo(
    () => (selectedGroupKey ? groups.find((group) => group.groupKey === selectedGroupKey) : undefined),
    [groups, selectedGroupKey],
  )

  useEffect(() => {
    if (selectedGroupKey && !selectedGroup) onSelectGroup(null)
  }, [selectedGroupKey, selectedGroup, onSelectGroup])

  function openFolder() {
    platform.downloads?.openFolder().catch((e) => notify(readable(e)))
  }

  function playGroup(group: Group, startJob?: Job) {
    const built = buildOfflineFilm(group, startJob)
    if (built) play(built.film, built.entry)
  }

  function confirmRemoveGroup(group: Group) {
    if (group.pending.length) removePendingGroup(group.groupKey)
    if (group.jobs.length) act({ action: 'remove_group', groupKey: group.groupKey })
    if (selectedGroupKey === group.groupKey) onSelectGroup(null)
    setRemoveGroupTarget(undefined)
  }

  return (
    <div ref={rootRef} className="content page narrow library">
      {selectedGroup ? (
        <GroupDetailView
          group={selectedGroup}
          onOpenFolder={platform.downloads ? openFolder : undefined}
          onPlayGroup={() => playGroup(selectedGroup)}
          onPlayEpisode={(job) => playGroup(selectedGroup, job)}
          onPauseGroup={() => pauseGroup(selectedGroup.groupKey)}
          onResumeGroup={() => resumeGroup(selectedGroup.groupKey)}
          onRemoveGroup={() => setRemoveGroupTarget(selectedGroup)}
          onCancelPreparingGroup={() => {
            removePendingGroup(selectedGroup.groupKey)
            if (!selectedGroup.jobs.length) onSelectGroup(null)
          }}
          onRetryPending={retry}
          onRemovePending={removePending}
          onJobAction={act}
          onRestartJob={setRestart}
          onRemoveJob={setRemove}
        />
      ) : (
        <>
          <div className="section-head flex-wrap gap-3">
            <div className="flex flex-wrap items-baseline gap-3">
              <h1 className="m-0">下载管理</h1>
              {stats.groupCount > 0 && <small className="tabular-nums">{stats.groupCount} 部</small>}
            </div>
            {platform.downloads && (
              <button className="secondary" onClick={openFolder}>
                <FolderOpen size={18} />
                打开下载目录
              </button>
            )}
          </div>
          {(stats.groupCount > 0 || filter !== 'all') && (
            <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
              <div className="w-full max-w-[354px]">
                <Choices
                  variant="formats"
                  label="下载状态"
                  value={filter}
                  items={
                    [
                      ['all', '全部 ' + stats.groupCount],
                      ['pending', '未完成 ' + stats.pendingGroupCount],
                      ['done', '已完成 ' + stats.doneGroupCount],
                    ] as const
                  }
                  onChoose={setFilter}
                />
              </div>
              {groups.some(isSeriesGroup) && (
                <small className="tabular-nums">
                  已完成 {stats.doneEpisodes} / {stats.totalEpisodes} 集
                </small>
              )}
            </div>
          )}
          {restoring && <p role="status">正在校验下载文件…</p>}
          {restoreError && <p role="alert">{restoreError}</p>}
          {!restoring && !restoreError && !visibleGroups.length && (
            <Empty icon={Download}>
              {filter === 'all'
                ? '暂无下载任务'
                : filter === 'done'
                  ? '暂无已完成的下载'
                  : '暂无未完成的下载'}
              {filter === 'all' ? (
                <button className="secondary" onClick={browse}>
                  去选片
                </button>
              ) : (
                <button className="text-button" onClick={() => setFilter('all')}>
                  查看全部
                </button>
              )}
            </Empty>
          )}
          <div className="download-groups group-list divide-y divide-line">
            {visibleGroups.map((group) => (
              <GroupCard
                key={group.groupKey}
                group={group}
                onOpen={() => {
                  origin.current = {
                    top: rootRef.current?.closest('.scroll')?.scrollTop ?? 0,
                    focus: !!rootRef.current?.querySelector('button:focus-visible'),
                    key: group.groupKey,
                  }
                  onSelectGroup(group.groupKey)
                }}
                onPlay={() => playGroup(group)}
                onPause={() => pauseGroup(group.groupKey)}
                onResume={() => resumeGroup(group.groupKey)}
                onRemove={() => setRemoveGroupTarget(group)}
                onCancelPreparing={() => removePendingGroup(group.groupKey)}
              />
            ))}
          </div>
        </>
      )}
      {restart && (
        <ConfirmDialog
          title="从头下载"
          confirmLabel="确认重新下载"
          onCancel={() => setRestart(undefined)}
          onConfirm={() => {
            act({ action: 'restart', id: restart.id })
            setRestart(undefined)
          }}
        >
          <p>将删除“{restart.title}”已下载的临时数据，并从头开始。当前进度无法恢复。</p>
        </ConfirmDialog>
      )}
      {remove && (
        <ConfirmDialog
          title="移除下载记录"
          confirmLabel="确认移除"
          onCancel={() => setRemove(undefined)}
          onConfirm={() => {
            act({ action: 'remove', id: remove.id })
            setRemove(undefined)
          }}
        >
          <p>
            “{remove.title}”
            {remove.status === 'done'
              ? ' 的文件仍将保留在下载目录。'
              : ' 尚未下载完成。移除记录会同时删除已下载的临时文件。'}
          </p>
        </ConfirmDialog>
      )}
      {removeGroupTarget && (
        <ConfirmDialog
          title="删除整部下载"
          confirmLabel="确认删除"
          onCancel={() => setRemoveGroupTarget(undefined)}
          onConfirm={() => confirmRemoveGroup(removeGroupTarget)}
        >
          <p>
            {removeGroupTarget.doneCount === removeGroupTarget.totalCount
              ? `“${removeGroupTarget.groupTitle}”共 ${removeGroupTarget.totalCount} 集，已下载完成的视频文件仍将保留在下载目录。`
              : removeGroupTarget.doneCount === 0
                ? `“${removeGroupTarget.groupTitle}”共 ${removeGroupTarget.totalCount} 集尚未下载完成，移除记录会同时删除已下载的临时文件。`
                : `“${removeGroupTarget.groupTitle}”已完成 ${removeGroupTarget.doneCount} 集的文件仍将保留在下载目录，其余未完成任务的临时文件将被删除。`}
          </p>
        </ConfirmDialog>
      )}
    </div>
  )
}

function groupControls(group: Group) {
  return {
    hasActiveJobs: group.runningCount > 0 || group.queuedCount > 0 || group.preparingCount > 0,
    hasResumable: group.pausedCount > 0 || group.failedCount > 0,
    retryOnly: group.failedCount > 0 && group.pausedCount === 0,
    onlyPreparing: !group.jobs.length && !group.failedCount,
  }
}

function GroupCard({
  group,
  onOpen,
  onPlay,
  onPause,
  onResume,
  onRemove,
  onCancelPreparing,
}: {
  group: Group
  onOpen: () => void
  onPlay: () => void
  onPause: () => void
  onResume: () => void
  onRemove: () => void
  onCancelPreparing: () => void
}) {
  const { label, detail } = groupSummary(group)
  const { hasActiveJobs, hasResumable, retryOnly, onlyPreparing } = groupControls(group)
  const indeterminate = isIndeterminateGroup(group)
  const series = isSeriesGroup(group)

  return (
    <motion.article
      className="download-group flex items-center gap-4 p-3.5 transition-colors duration-150 hover:bg-white/4 max-[720px]:flex-col max-[720px]:items-stretch sm:p-4"
      role="group"
      aria-label={group.groupTitle}
      data-state={group.status}
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={appleSpring.list}
    >
      <button
        type="button"
        className="group/card flex min-w-0 flex-1 items-center justify-start gap-4 rounded-[10px] text-left whitespace-normal active:scale-100"
        data-download-key={group.groupKey}
        aria-label={'查看 ' + group.groupTitle + (series ? ' 分集' : ' 下载详情')}
        onClick={onOpen}
      >
        <div className="relative aspect-[2/3] w-[72px] shrink-0 overflow-hidden rounded-action bg-surface ring-1 ring-white/10 max-[590px]:w-[60px] [&_.fallback]:justify-start [&_.fallback]:gap-1.5 [&_.fallback]:px-2 [&_.fallback]:pt-3 [&_.fallback]:pb-7 [&_.fallback]:text-[11px] [&_.fallback]:leading-[1.3] [&_.fallback_b]:line-clamp-2 [&_.fallback_svg]:size-5 max-[590px]:[&_.fallback]:pt-2.5 max-[590px]:[&_.fallback_b]:line-clamp-1">
          <Artwork film={posterFilm(group.groupTitle, group.poster)} />
          {series && (
            <span
              className={cn(
                'absolute right-1.5 bottom-1.5 max-w-[calc(100%-12px)] truncate rounded-[5px] bg-[#0b0b0ed8] px-1.5 py-0.5 text-[11px] leading-tight font-medium tabular-nums backdrop-blur-[8px] max-[590px]:right-1 max-[590px]:bottom-1 max-[590px]:max-w-[calc(100%-8px)] max-[590px]:px-1 max-[590px]:text-[10px]',
                group.status === 'done' ? 'text-selected-text' : 'text-white',
              )}
            >
              {coverBadge(group)}
            </span>
          )}
        </div>
        <div className="label grid min-w-0 flex-1 gap-1.5 tabular-nums [overflow-wrap:anywhere]">
          <div className="flex min-w-0 items-center gap-2">
            <strong
              className="truncate text-[16px] font-[580] text-foreground transition-colors duration-150 group-hover/card:text-accent"
              title={group.groupTitle}
            >
              {group.groupTitle}
            </strong>
            {group.qualities[0] && (
              <span className="shrink-0 text-[12px] text-muted">{group.qualities[0]}</span>
            )}
            <ChevronRight
              size={16}
              aria-hidden
              className="ml-auto shrink-0 text-muted transition-transform duration-150 group-hover/card:translate-x-0.5 group-hover/card:text-accent"
            />
          </div>
          <small className="truncate">
            <span className="font-medium">{label}</span>
            {detail && <> · {detail}</>}
          </small>
          {group.status !== 'done' && (
            <progress
              className="h-1.5"
              aria-label={group.groupTitle + ' 下载进度'}
              max={1000}
              value={indeterminate ? undefined : Math.round(group.progress * 1000)}
            />
          )}
          {group.firstError && group.failedCount > 0 && (
            <span className="error truncate">{group.firstError}</span>
          )}
        </div>
      </button>
      <div className="row shrink-0 justify-end max-[720px]:w-full max-[720px]:border-t max-[720px]:border-white/8 max-[720px]:pt-3">
        {group.status === 'done' ? (
          <button className="secondary" onClick={onPlay}>
            <Play size={15} />
            离线播放
          </button>
        ) : (
          group.doneCount > 0 && <Icon label="离线播放" icon={Play} onClick={onPlay} />
        )}
        {hasActiveJobs && <Icon label={series ? '全部暂停' : '暂停下载'} icon={Pause} onClick={onPause} />}
        {!hasActiveJobs && hasResumable && (
          <Icon
            label={retryOnly ? '重试失败' : series ? '全部继续' : '继续下载'}
            icon={retryOnly ? RefreshCw : Download}
            onClick={onResume}
          />
        )}
        {(!hasActiveJobs || onlyPreparing) &&
          (onlyPreparing ? (
            <Icon label="取消准备" icon={X} onClick={onCancelPreparing} />
          ) : (
            <Icon label="删除整部" icon={Trash2} onClick={onRemove} />
          ))}
      </div>
    </motion.article>
  )
}

function GroupDetailView({
  group,
  onOpenFolder,
  onPlayGroup,
  onPlayEpisode,
  onPauseGroup,
  onResumeGroup,
  onRemoveGroup,
  onCancelPreparingGroup,
  onRetryPending,
  onRemovePending,
  onJobAction,
  onRestartJob,
  onRemoveJob,
}: {
  group: Group
  onOpenFolder?: () => void
  onPlayGroup: () => void
  onPlayEpisode: (job: Job) => void
  onPauseGroup: () => void
  onResumeGroup: () => void
  onRemoveGroup: () => void
  onCancelPreparingGroup: () => void
  onRetryPending: (item: PendingDownload) => void
  onRemovePending: (item: PendingDownload) => void
  onJobAction: (a: Action) => void
  onRestartJob: (job: Job) => void
  onRemoveJob: (job: Job) => void
}) {
  const { label, detail } = groupSummary(group)
  const { hasActiveJobs, hasResumable, retryOnly, onlyPreparing } = groupControls(group)
  const indeterminate = isIndeterminateGroup(group)
  const series = isSeriesGroup(group)
  const single = series ? undefined : group.jobs[0]

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={appleSpring.list}
    >
      <section
        className="download-group group-list mb-6 flex items-center gap-5 p-4 max-[440px]:flex-col max-[440px]:items-start sm:p-5"
        aria-label={group.groupTitle + ' 概览'}
        data-state={group.status}
      >
        <div className="relative aspect-[2/3] w-[96px] shrink-0 overflow-hidden rounded-action bg-surface ring-1 ring-white/10 max-[590px]:w-[76px] [&_.fallback]:gap-2 [&_.fallback]:p-2.5 [&_.fallback]:text-[12px] [&_.fallback_svg]:size-6">
          <Artwork film={posterFilm(group.groupTitle, group.poster)} eager />
        </div>
        <div className="label grid min-w-0 flex-1 gap-2 tabular-nums [overflow-wrap:anywhere]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h1
                tabIndex={-1}
                className="m-0 text-[22px] leading-[1.3] font-semibold tracking-normal sm:text-[26px]"
              >
                {group.groupTitle}
              </h1>
              {group.qualities.map((q) => (
                <span
                  key={q}
                  className="rounded-[5px] border border-white/12 bg-white/[0.07] px-2 py-0.5 text-[12px] leading-tight font-medium text-[#d8d8e0]"
                >
                  {q}
                </span>
              ))}
            </div>
            {onOpenFolder && (
              <button className="secondary" onClick={onOpenFolder}>
                <FolderOpen size={17} />
                打开下载目录
              </button>
            )}
          </div>
          <small>
            <span className="font-medium">{label}</span>
            {detail && <> · {single ? formatJobProgress(single, true) : detail}</>}
          </small>
          {single?.error && <span className="error">{single.error}</span>}
          {group.status !== 'done' && (
            <progress
              className="h-1.5"
              aria-label={group.groupTitle + ' 总下载进度'}
              max={1000}
              value={indeterminate ? undefined : Math.round(group.progress * 1000)}
            />
          )}
          <div className="row mt-1.5 flex-wrap">
            {group.doneCount > 0 && (
              <button className="primary small" onClick={onPlayGroup}>
                <Play size={15} />
                离线播放
              </button>
            )}
            {hasActiveJobs && (
              <button className="secondary" onClick={onPauseGroup}>
                <Pause size={15} />
                {series ? '全部暂停' : '暂停下载'}
              </button>
            )}
            {!hasActiveJobs && hasResumable && (
              <button className="secondary" onClick={onResumeGroup}>
                {retryOnly ? <RefreshCw size={15} /> : <Download size={15} />}
                {retryOnly ? '重试失败' : series ? '全部继续' : '继续下载'}
              </button>
            )}
            {single && !hasActiveJobs && (
              <>
                {single.status !== 'done' &&
                  (single.done > 0 || single.bytesDone > 0 || single.status === 'failed') && (
                    <button className="text-button" onClick={() => onRestartJob(single)}>
                      从头下载
                    </button>
                  )}
                <button className="text-button" onClick={() => onRemoveJob(single)}>
                  移除记录
                </button>
              </>
            )}
            {(!hasActiveJobs || onlyPreparing) &&
              (onlyPreparing ? (
                <button className="secondary" onClick={onCancelPreparingGroup}>
                  <X size={15} />
                  取消准备
                </button>
              ) : (
                <button className="secondary" onClick={onRemoveGroup}>
                  <Trash2 size={15} />
                  删除整部
                </button>
              ))}
          </div>
        </div>
      </section>

      {series && (
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h2 className="m-0 text-[16px] font-semibold">分集列表</h2>
          <small className="tabular-nums">
            {group.doneCount}/{group.totalCount} 集已完成
          </small>
        </div>
      )}

      {series && (
        <div className="download-list group-list divide-y divide-line">
          {group.items.map((item) => {
            if (item.kind === 'pending') {
              const p = item.pending
              const displayName = p.episodeName || p.groupTitle
              return (
                <div
                  key={'pending:' + p.id}
                  className="job flex items-center gap-4 px-5 py-3 transition-colors duration-150 hover:bg-white/4 max-[760px]:flex-wrap max-[500px]:flex-col max-[500px]:items-stretch"
                  role="group"
                  aria-label={displayName}
                  data-state={p.error ? 'failed' : p.paused ? 'paused' : 'queued'}
                >
                  <div className="label grid min-w-0 flex-1 gap-1.5 tabular-nums [overflow-wrap:anywhere]">
                    <div className="flex min-w-0 items-center gap-2">
                      <strong className="font-[550]">{displayName}</strong>
                      {p.quality && <span className="shrink-0 text-[12px] text-muted">{p.quality}</span>}
                    </div>
                    {p.error ? (
                      <span className="error">{p.error}</span>
                    ) : (
                      <small>{p.paused ? '已暂停' : '正在准备下载'}</small>
                    )}
                  </div>
                  <div className="row min-w-[162px] shrink-0 justify-end">
                    {p.paused && <Icon label="继续下载" icon={Download} onClick={() => onRetryPending(p)} />}
                    {p.error && <Icon label="重试下载" icon={RefreshCw} onClick={() => onRetryPending(p)} />}
                    <Icon
                      label={p.error ? '移除记录' : '取消准备'}
                      icon={X}
                      onClick={() => onRemovePending(p)}
                    />
                  </div>
                </div>
              )
            }

            const j = item.job
            const active = j.status === 'running' || j.status === 'queued'
            const detail = formatJobProgress(j, true)
            const displayName = j.episodeName || j.groupTitle
            return (
              <div
                key={j.id}
                className="job flex items-center gap-4 px-5 py-3 transition-colors duration-150 hover:bg-white/4 max-[760px]:flex-wrap max-[500px]:flex-col max-[500px]:items-stretch"
                role="group"
                aria-label={displayName}
                data-state={j.status}
              >
                <div className="label grid min-w-0 flex-1 gap-1.5 tabular-nums [overflow-wrap:anywhere]">
                  <div className="flex min-w-0 items-center gap-2">
                    <strong className="font-[550]" title={j.title}>
                      {displayName}
                    </strong>
                    {j.quality && <span className="shrink-0 text-[12px] text-muted">{j.quality}</span>}
                  </div>
                  <small>
                    <span>{states[j.status]}</span>
                    {detail && <> · {detail}</>}
                  </small>
                  {j.status !== 'done' && (
                    <progress
                      className="h-1"
                      aria-label={displayName + ' 下载进度'}
                      max={j.total || 1}
                      value={j.total ? j.done : j.status === 'running' ? undefined : 0}
                    />
                  )}
                  {j.error && <span className="error">{j.error}</span>}
                </div>
                <div className="row min-w-[162px] shrink-0 justify-end">
                  {j.status === 'done' ? (
                    <button className="secondary" onClick={() => onPlayEpisode(j)}>
                      <Play size={16} />
                      离线播放
                    </button>
                  ) : (
                    <Icon
                      label={active ? '暂停下载' : j.status === 'failed' ? '重试下载' : '继续下载'}
                      icon={active ? Pause : j.status === 'failed' ? RefreshCw : Download}
                      onClick={() => onJobAction({ action: active ? 'pause' : 'resume', id: j.id })}
                    />
                  )}
                  {!active &&
                    j.status !== 'done' &&
                    (j.done > 0 || j.bytesDone > 0 || j.status === 'failed') && (
                      <button className="text-button" onClick={() => onRestartJob(j)}>
                        从头下载
                      </button>
                    )}
                  {!active && <Icon label="移除记录" icon={X} onClick={() => onRemoveJob(j)} />}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </motion.div>
  )
}
