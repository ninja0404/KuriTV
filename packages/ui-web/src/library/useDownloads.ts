import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  defaultDownloadLimit,
  formatQualityShort,
  isValidDownloadLimit,
  maxDownloadLimit,
  downloadRates,
  readable,
  type Action,
  type DownloadLimit,
  type DownloadTarget,
  type Job,
  type PendingJob,
  type Program,
  type Samples,
} from '@kuritv/core'
import { useRuntime } from '../runtime'
import { getClientId } from '../storage'
import { useStored } from '../useStored'

export type PendingDownload = PendingJob & {
  episode: Program
  height?: number
}

type Preparation = { controller: AbortController; submitted: boolean }

const EMPTY_JOBS: Job[] = []

function episodeLabel(episode: Program) {
  return episode.number || episode.routes.some((r) => r.film.lines[r.line].episodes.length > 1)
    ? episode.name
    : ''
}

export function useDownloads(page: string, notify: (message: string) => void) {
  const client = useRuntime()
  const { platform, downloadJobs, selectDownload } = client
  const queryClient = useQueryClient()
  const queryKey = useMemo(() => ['downloads', getClientId(client)] as const, [client])
  const [pending, setPending] = useState<PendingDownload[]>([])
  const [saved, saveLimit] = useStored<DownloadLimit>('downloadConcurrency', defaultDownloadLimit)
  const initial = useRef(saved)
  const needsInitialSync =
    !!platform.downloads &&
    initial.current !== defaultDownloadLimit &&
    isValidDownloadLimit(initial.current)
  const [ready, setReady] = useState(!needsInitialSync)
  const [limit, setLimit] = useState<DownloadLimit>(defaultDownloadLimit)
  const [changing, setChanging] = useState(false)
  const queue = useRef(Promise.resolve())
  const running = useRef(new Map<PendingDownload, Preparation>())
  const samples = useRef<Samples>(new Map())
  const lastError = useRef<unknown>(null)

  const request = useCallback(
    (action?: Action, task?: Preparation) => {
      const next = queue.current.then(async () => {
        const signal = task?.controller.signal
        if (signal?.aborted) return
        await queryClient.cancelQueries({ queryKey })
        if (signal?.aborted) return
        if (task) task.submitted = true
        const result = await downloadJobs(action)
        const rated = downloadRates(samples.current, result, performance.now())
        queryClient.setQueryData(queryKey, rated)
        return rated
      })
      queue.current = next.then(
        () => {},
        () => {},
      )
      return next
    },
    [downloadJobs, queryClient, queryKey],
  )

  const query = useQuery<Job[]>({
    queryKey,
    networkMode: 'always',
    enabled: !!platform.downloads && ready,
    queryFn: async () => {
      const result = await downloadJobs()
      return downloadRates(samples.current, result, performance.now())
    },
    refetchInterval: (q) => {
      const rows = q.state.data ?? EMPTY_JOBS
      const active = rows.some((j) => j.status === 'running' || j.status === 'queued')
      if (!active) return false
      return page === '下载管理' ? 750 : 2000
    },
  })

  useEffect(() => {
    if (query.error && query.error !== lastError.current) {
      lastError.current = query.error
      notify(readable(query.error))
    }
  }, [query.error, notify])

  const { mutateAsync } = useMutation<Job[] | undefined, Error, Action | undefined>({
    networkMode: 'always',
    mutationFn: (action) => request(action),
  })

  const downloads = useCallback(
    async (action?: Action) => {
      if (!platform.downloads) return
      const adjusting = action?.action === 'concurrency'
      if (adjusting) setChanging(true)
      try {
        await mutateAsync(action)
        if (adjusting) {
          setLimit(action.limit)
          saveLimit(action.limit)
        }
        if (action?.action === 'add') notify('已加入下载队列')
      } catch (e) {
        notify(readable(e))
        if (adjusting) await request().catch((error) => notify(readable(error)))
      } finally {
        if (adjusting) setChanging(false)
      }
    },
    [mutateAsync, request, notify, platform.downloads, saveLimit],
  )

  useEffect(() => {
    if (!platform.downloads) return
    const value = initial.current
    if (value !== defaultDownloadLimit && isValidDownloadLimit(value)) {
      void downloads({ action: 'concurrency', limit: value }).finally(() => setReady(true))
    }
    const active = running.current
    return () => {
      for (const { controller } of active.values()) controller.abort()
      active.clear()
    }
  }, [downloads, platform.downloads])

  const jobs = query.data ?? EMPTY_JOBS
  const busy = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length
  const preparing = pending.filter((p) => !p.error && !p.paused)

  const prepare = useCallback(
    (target: DownloadTarget, episodes: Program[], height?: number) => {
      let duplicate = false
      let addedCount = 0
      setPending((list) => {
        const known = new Set(list.map((item) => item.episode.url))
        const added = episodes.filter((item) => !known.has(item.url))
        if (!added.length) {
          duplicate = true
          return list
        }
        addedCount = added.length
        const baseTime = Date.now()
        return [
          ...list,
          ...added.map((episode, index) => ({
            id: episode.url,
            groupKey: target.groupKey,
            groupTitle: target.groupTitle,
            episodeName: episodeLabel(episode),
            quality: height ? formatQualityShort(height) : '',
            poster: target.poster,
            episode,
            height,
            createdAt: baseTime + index,
          })),
        ]
      })
      if (duplicate) notify('下载列表里已有此视频')
      else if (addedCount > 0) notify(addedCount > 1 ? `正在准备下载 ${addedCount} 集` : '正在准备下载')
    },
    [notify],
  )

  function stopPreparing(item: PendingDownload) {
    const task = running.current.get(item)
    if (task?.submitted) return false
    task?.controller.abort()
    running.current.delete(item)
    return true
  }

  function removePending(item: PendingDownload) {
    if (!stopPreparing(item)) return notify('正在加入下载队列，请稍后暂停或移除')
    setPending((list) => list.filter((p) => p !== item))
  }

  function stopPendingGroup(groupKey: string) {
    let submitted: PendingDownload | undefined
    for (const item of running.current.keys()) {
      if (item.groupKey === groupKey && !stopPreparing(item)) submitted = item
    }
    return submitted
  }

  function removePendingGroup(groupKey: string) {
    const submitted = stopPendingGroup(groupKey)
    setPending((list) => list.filter((p) => p.groupKey !== groupKey || p === submitted))
    if (submitted) notify('有一集正在加入下载队列，请稍后暂停或移除')
  }

  function pauseGroup(groupKey: string) {
    const submitted = stopPendingGroup(groupKey)
    setPending((list) =>
      list.map((p) =>
        p.groupKey === groupKey && p !== submitted && !p.error && !p.paused ? { ...p, paused: true } : p,
      ),
    )
    if (
      submitted ||
      jobs.some((j) => j.groupKey === groupKey && (j.status === 'running' || j.status === 'queued'))
    ) {
      void downloads({ action: 'pause_group', groupKey })
    }
  }

  function retry(item: PendingDownload) {
    setPending((list) => list.map((p) => (p === item ? { ...p, error: undefined, paused: false } : p)))
  }

  function resumeGroup(groupKey: string) {
    if (jobs.some((j) => j.groupKey === groupKey && (j.status === 'paused' || j.status === 'failed'))) {
      void downloads({ action: 'resume_group', groupKey })
    }
    setPending((list) =>
      list.map((p) =>
        p.groupKey === groupKey && (p.error || p.paused) ? { ...p, error: undefined, paused: false } : p,
      ),
    )
  }

  useEffect(() => {
    if (!ready) return
    const active = running.current
    async function run(item: PendingDownload, task: Preparation) {
      const { signal } = task.controller
      const { episode, height } = item
      const hints = new Map(episode.routes.filter((r) => r.height).map((r) => [r.url, r.height!]))
      try {
        const result = await selectDownload(
          episode.routes.map((r) => r.url),
          signal,
          hints,
          height,
        )
        if (signal.aborted) return
        if (!result) throw Error('暂时没有可下载的版本')
        await request(
          {
            action: 'add',
            url: result.url,
            groupKey: item.groupKey,
            groupTitle: item.groupTitle,
            episodeName: item.episodeName,
            quality: result.height ? formatQualityShort(result.height) : '',
            poster: item.poster,
          },
          task,
        )
        if (!signal.aborted) setPending((list) => list.filter((p) => p !== item))
      } catch (e) {
        if (signal.aborted) return
        setPending((list) => list.map((p) => (p === item ? { ...p, error: readable(e) } : p)))
        notify('有视频未能加入队列，可在下载管理中重试')
      } finally {
        if (!signal.aborted) active.delete(item)
      }
    }
    const prepLimit = limit ?? maxDownloadLimit
    for (const item of pending) {
      if (active.size >= prepLimit) break
      if (item.error || item.paused || active.has(item)) continue
      const task = { controller: new AbortController(), submitted: false }
      active.set(item, task)
      void run(item, task)
    }
  }, [pending, limit, ready, request, selectDownload, notify])

  return {
    restoring: !ready || query.isPending,
    restoreError: query.error && !query.data ? readable(query.error) : undefined,
    jobs,
    downloads,
    pending,
    prepare,
    retry,
    pauseGroup,
    resumeGroup,
    removePending,
    removePendingGroup,
    downloadLimit: platform.downloads
      ? {
          value: limit,
          disabled: changing,
          onChange: (n: DownloadLimit) => void downloads({ action: 'concurrency', limit: n }),
        }
      : undefined,
    busy: busy + preparing.length,
  }
}
