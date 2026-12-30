import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import {
  unrankedGroup,
  filmId,
  mergeCatalogGroups,
  readable,
  resolveRequestCategory,
  streamCacheKey,
  type CatalogGroup,
  type ChannelRequest,
  type Client,
  type Film,
  type Source,
  type StreamBatch,
  type StreamSearchMode,
  type StreamSearchRequest,
} from '@kuritv/core'
import { useRuntime } from '../runtime'
import { getClientId } from '../storage'

export type ResultBatch = ChannelRequest & {
  films: Film[]
  loading: boolean
  error?: string
  page: number
  ended?: boolean
}

type ResultsState = {
  key: string
  batches: ResultBatch[]
  groups: CatalogGroup[]
  done: boolean
  pageFailed: boolean
}

type CachedSnapshot = Pick<ResultsState, 'batches' | 'groups'>

const SEARCH_STALE_MS = 90_000
const DEFAULT_CONCURRENCY = 6
const LARGE_BATCH_CONCURRENCY = 8
// 略长于服务端 250ms 的分组推送间隔，同时限制连续推送时的首屏等待。
const BROWSE_SETTLE_MS = 360
const BROWSE_MAX_WAIT_MS = 1200

function keepBrowseOrder(previous: CatalogGroup[], incoming: CatalogGroup[]) {
  if (!previous.length || previous === incoming) return incoming
  const remaining = new Map(incoming.map((group) => [group.id, group]))
  const byMember = new Map<string, CatalogGroup>()
  for (const group of incoming) {
    for (const film of group.members) byMember.set(filmId(film), group)
  }
  const ordered: CatalogGroup[] = []
  for (const group of previous) {
    const updated = remaining.get(group.id) ?? byMember.get(filmId(group.members[0]))
    if (updated && remaining.delete(updated.id)) ordered.push(updated)
  }
  return ordered.concat([...remaining.values()])
}

function dedupeRequests(requests: readonly ChannelRequest[]): ChannelRequest[] {
  const unique = new Map<string, ChannelRequest>()
  for (const row of requests) {
    const resolved = resolveRequestCategory(row)
    const id = JSON.stringify([
      row.source.kind,
      row.source.url,
      resolved.category ?? null,
      resolved.allowedCategories ?? null,
    ])
    if (!unique.has(id)) unique.set(id, row)
  }
  return Array.from(unique.values())
}

function buildStreamRequest(
  rows: readonly { row: ChannelRequest; page: number }[],
  query: string,
  mode: StreamSearchMode,
): StreamSearchRequest {
  return {
    queries: rows.map(({ row, page }) => {
      const { category, allowedCategories } = resolveRequestCategory(row)
      return {
        kind: row.source.kind,
        url: row.source.url,
        sourceName: row.source.name,
        query,
        page,
        category: category ?? null,
        allowedCategories: allowedCategories ?? null,
      }
    }),
    query,
    mode,
    concurrency: rows.length > 12 ? LARGE_BATCH_CONCURRENCY : DEFAULT_CONCURRENCY,
  }
}

function hydrateGroups(groups: CatalogGroup[], sourceByUrl: ReadonlyMap<string, Source>): CatalogGroup[] {
  return groups.map((group) => ({
    ...group,
    members: group.members.map((member) => {
      const local = sourceByUrl.get(member.source.url)
      return { ...member, source: local ?? member.source, workId: group.id }
    }),
  }))
}

function attachBatch(row: ResultBatch, batch: StreamBatch, known = new Set<string>()): ResultBatch {
  if (batch.error) return { ...row, loading: false, error: batch.error }
  const added: Film[] = []
  for (const item of batch.films) {
    const film = { ...item, source: row.source }
    const id = filmId(film)
    if (known.has(id)) continue
    known.add(id)
    added.push(film)
  }
  const reachedCap = row.maxPages !== undefined && row.page >= row.maxPages
  return {
    ...row,
    films: added.length ? row.films.concat(added) : row.films,
    loading: false,
    ended: !added.length || row.source.kind === 'm3u' || reachedCap,
  }
}

export function createResultSession(
  client: Client,
  queryClient: QueryClient,
  requests: readonly ChannelRequest[],
  query: string,
  mode: StreamSearchMode = query ? 'search' : 'browse',
) {
  const slots = dedupeRequests(requests)
  const sourceByUrl = new Map(slots.map(({ source }) => [source.url, source]))
  const firstReq = buildStreamRequest(
    slots.map((row) => ({ row, page: 1 })),
    query,
    mode,
  )
  const clientId = getClientId(client)
  const streamKey = streamCacheKey(firstReq)
  const key = clientId + '|' + streamKey
  const cacheKey = ['stream-results', clientId, streamKey] as const

  function readCached(): CachedSnapshot | undefined {
    if (!slots.length) return
    const cached = queryClient.getQueryState<CachedSnapshot>(cacheKey)
    if (cached?.data && Date.now() - cached.dataUpdatedAt < SEARCH_STALE_MS) return cached.data
  }

  const cached = readCached()
  const initial: ResultsState = {
    key,
    batches: cached?.batches ?? slots.map((row) => ({ ...row, page: 0, films: [], loading: true })),
    groups: cached ? hydrateGroups(cached.groups, sourceByUrl) : [],
    done: !!cached || !slots.length,
    pageFailed: false,
  }

  function start(setState: (state: ResultsState) => void) {
    const controller = new AbortController()
    const { signal } = controller
    const known = initial.batches.map((row) => new Set(row.films.map(filmId)))
    let batches = initial.batches
    let groups = initial.groups
    let hasServerGroups = !!cached
    let inFlight = false
    let timer: ReturnType<typeof setTimeout> | undefined

    function load(retry: boolean) {
      if (signal.aborted || inFlight) return
      const tasks: number[] = []
      const previous = batches
      const baseGroups = groups
      batches = previous.map((row, index) => {
        if (row.ended || retry !== (row.error !== undefined)) return row
        const nextPage = retry ? row.page : row.page + 1
        if (row.maxPages !== undefined && nextPage > row.maxPages) return { ...row, ended: true }
        tasks.push(index)
        return { ...row, page: nextPage, loading: true, error: undefined }
      })
      if (!tasks.length) return
      inFlight = true
      const first = !retry && tasks.every((index) => batches[index].page === 1)
      const streamReq = first
        ? firstReq
        : buildStreamRequest(
            tasks.map((index) => ({ row: batches[index], page: batches[index].page })),
            query,
            mode,
          )
      const roundFilms: Film[] = []
      let pending: CatalogGroup[] | undefined
      let deadline: number | undefined

      function settle() {
        clearTimeout(timer)
        deadline = undefined
        if (!pending) return
        const hydrated = hydrateGroups(pending, sourceByUrl)
        const incoming = first ? hydrated : mergeCatalogGroups(baseGroups, hydrated)
        groups = mode === 'browse' ? keepBrowseOrder(groups, incoming) : incoming
        pending = undefined
      }

      function scheduleBrowse() {
        const now = performance.now()
        deadline ??= now + BROWSE_MAX_WAIT_MS
        clearTimeout(timer)
        timer = setTimeout(
          () => {
            settle()
            commit()
          },
          Math.min(BROWSE_SETTLE_MS, deadline - now),
        )
      }

      function commit(pageFailed = false) {
        setState({
          key,
          batches: batches.slice(),
          groups,
          done: !inFlight,
          pageFailed,
        })
      }

      function appendUnranked() {
        const seen = new Set(groups.flatMap((group) => group.members.map(filmId)))
        const unranked = roundFilms.filter((film) => !seen.has(filmId(film))).map(unrankedGroup)
        return mergeCatalogGroups(groups, unranked)
      }

      commit()
      void client
        .streamSearch(
          streamReq,
          {
            onBatch(batch) {
              if (signal.aborted) return
              const index = tasks[batch.index]
              const row = batches[index]
              const result = attachBatch(row, batch, known[index])
              batches[index] = result
              for (let i = row.films.length; i < result.films.length; i++) roundFilms.push(result.films[i])
              if (mode === 'browse' || hasServerGroups) return
              groups = appendUnranked()
              commit()
            },
            onGroups(event) {
              if (signal.aborted) return
              hasServerGroups = true
              pending = event.groups
              if (event.final) return
              if (mode === 'browse') scheduleBrowse()
              else {
                settle()
                commit()
              }
            },
            onDone() {
              if (signal.aborted) return
              settle()
              if (
                first &&
                batches.every((row) => !row.error) &&
                batches.reduce((n, row) => n + row.films.length, 0) < 1500
              ) {
                queryClient.setQueryData<CachedSnapshot>(cacheKey, { batches, groups })
              }
              inFlight = false
              commit(tasks.every((index) => !!batches[index].error))
            },
          },
          signal,
        )
        .catch((error) => {
          if (signal.aborted) return
          const message = readable(error) || '片源请求失败'
          const missing = tasks.filter((index) => batches[index].loading)
          const failed = missing.length ? missing : tasks
          for (const index of failed) {
            batches[index] = { ...batches[index], loading: false, ended: false, error: message }
          }
          settle()
          groups = appendUnranked()
          inFlight = false
          commit(true)
          if (!missing.length) {
            // 没有最终分组时可展示部分结果，但整页重试要以本轮开始前的内容判重。
            for (const index of tasks) {
              const films = previous[index].films
              batches[index] = { ...batches[index], films }
              known[index] = new Set(films.map(filmId))
            }
            groups = baseGroups
          }
        })
    }

    if (initial.done) setState(initial)
    else load(false)
    return {
      load,
      dispose() {
        clearTimeout(timer)
        controller.abort()
      },
    }
  }

  return { initial, start }
}

export function useResults(
  requests: readonly ChannelRequest[],
  query: string,
  mode: StreamSearchMode = query ? 'search' : 'browse',
) {
  const client = useRuntime()
  const queryClient = useQueryClient()
  const session = useMemo(
    () => createResultSession(client, queryClient, requests, query, mode),
    [client, queryClient, requests, query, mode],
  )
  const [state, setState] = useState(session.initial)
  const request = useRef<(retry: boolean) => void>(null)
  useLayoutEffect(() => {
    const current = session.start(setState)
    request.current = current.load
    return () => {
      request.current = null
      current.dispose()
    }
  }, [client, queryClient, session.initial.key])

  return {
    ...(state.key === session.initial.key ? state : session.initial),
    retry: () => request.current?.(true),
    more: () => request.current?.(false),
  }
}
