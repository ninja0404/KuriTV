import { parseLocalMedia } from './localMedia'
import { isPlaylist } from './recovery'
import { createStreamSelector } from './streamSelection'
import { createFeaturedLoader } from './featured'
import { mergeCatalogGroups } from './films'
import type {
  Action,
  ApiFilm,
  CatalogGroup,
  Film,
  Job,
  Kind,
  Line,
  RemoteKind,
  Source,
  SourceCheckResult,
  SourceTaxonomy,
} from './model'
import type { PlatformAdapter } from './platform'

export type StreamQuery = {
  kind: Kind
  url: string
  sourceName?: string
  query: string
  page: number
  category?: number | null
  allowedCategories?: number[] | null
}

export type StreamSearchMode = 'search' | 'browse'

export type StreamSearchRequest = {
  queries: StreamQuery[]
  query?: string
  mode?: StreamSearchMode
  concurrency?: number
}

export type StreamBatch = {
  index: number
  kind: Kind
  url: string
  category?: number
  films: ApiFilm[]
  error?: string
}

export type StreamGroupsEvent = {
  groups: CatalogGroup[]
  completed: number
  total: number
  final: boolean
}

export type StreamSearchHandlers = {
  onBatch?: (batch: StreamBatch) => void
  onGroups?: (event: StreamGroupsEvent) => void
  onDone?: () => void
}

export type StreamSearchResult = {
  batches: StreamBatch[]
  groups: CatalogGroup[]
  completed: number
  total: number
}

export type Client = ReturnType<typeof createClient>

const MAX_STREAM_QUERIES = 128
const MAX_SOURCE_CHECKS = 128
export function streamCacheKey(request: StreamSearchRequest) {
  return JSON.stringify({
    mode: request.mode ?? 'browse',
    query: request.query ?? '',
    queries: request.queries.map((q) => [
      q.kind,
      q.url,
      q.query,
      q.page,
      q.category ?? null,
      q.allowedCategories ?? null,
    ]),
  })
}

function createSseParser(emit: (eventName: string, data: string) => void) {
  const fragments: string[] = []
  const dataLines: string[] = []
  let eventName = 'message'
  return (chunk: string) => {
    const lines = chunk.split('\n')
    const tail = lines.pop()!
    for (const part of lines) {
      const raw = fragments.length ? fragments.join('') + part : part
      fragments.length = 0
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!line) {
        if (dataLines.length) emit(eventName, dataLines.join('\n'))
        dataLines.length = 0
        eventName = 'message'
        continue
      }
      if (line.startsWith(':')) continue
      const colon = line.indexOf(':')
      const field = colon === -1 ? line : line.slice(0, colon)
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '')
      if (field === 'event') eventName = value || 'message'
      else if (field === 'data') dataLines.push(value)
    }
    if (tail) fragments.push(tail)
  }
}

async function consumeSseStream(
  response: Response,
  signal: AbortSignal,
  missingStreamError: string,
  onEvent: (name: string, data: string) => void,
  isDone: () => boolean,
) {
  if (!response.body || !response.headers.get('content-type')?.toLowerCase().includes('text/event-stream')) {
    throw Error(missingStreamError)
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const parse = createSseParser((name, data) => {
    signal.throwIfAborted()
    if (isDone()) return
    onEvent(name, data)
  })
  try {
    while (!isDone()) {
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      parse(decoder.decode(value, { stream: true }))
      signal.throwIfAborted()
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function readSearchStream(
  response: Response,
  total: number,
  signal: AbortSignal,
  onBatch: (batch: StreamBatch) => void,
  onGroups: (groups: CatalogGroup[]) => void,
) {
  const seen = new Set<number>()
  let finalGroups: CatalogGroup[] | undefined
  let finished = false

  await consumeSseStream(
    response,
    signal,
    '当前节点未提供流式检索事件流',
    (name, data) => {
      if (name === 'batch') {
        const batch = JSON.parse(data) as StreamBatch
        const { index } = batch
        if (
          !Number.isInteger(index) ||
          index < 0 ||
          index >= total ||
          seen.has(index) ||
          typeof batch.kind !== 'string' ||
          typeof batch.url !== 'string' ||
          !Array.isArray(batch.films)
        )
          throw Error('检索批次无效，请重试')
        seen.add(index)
        onBatch(batch)
      } else if (name === 'groups') {
        const event = JSON.parse(data) as StreamGroupsEvent
        if (
          finalGroups ||
          !Array.isArray(event.groups) ||
          event.total !== total ||
          event.completed !== seen.size ||
          event.final !== (seen.size === total)
        )
          throw Error('检索分组进度无效，请重试')
        if (event.final) finalGroups = event.groups
        else onGroups(event.groups)
      } else if (name === 'done') {
        finished = true
      }
    },
    () => finished,
  )
  if (!finished || !finalGroups) throw Error('检索中断，未收到完整结果，请重试')
  return finalGroups
}

async function readSourceCheckStream(
  response: Response,
  expectedTotal: number,
  signal: AbortSignal,
  onResult: (result: SourceCheckResult) => void,
) {
  let received = 0
  let okCount = 0
  let failedCount = 0
  let finished = false

  await consumeSseStream(
    response,
    signal,
    '当前节点未提供片源检测事件流',
    (name, data) => {
      if (name === 'result') {
        const item = JSON.parse(data) as SourceCheckResult
        if (
          !item ||
          typeof item !== 'object' ||
          typeof item.url !== 'string' ||
          typeof item.ok !== 'boolean' ||
          typeof item.latencyMs !== 'number' ||
          (item.error !== undefined && typeof item.error !== 'string')
        ) {
          throw Error('片源检测结果格式无效，请重试')
        }
        received += 1
        if (item.ok) okCount += 1
        else failedCount += 1
        onResult(item)
      } else if (name === 'done') {
        const summary = JSON.parse(data) as { total: number; ok: number; failed: number }
        if (
          !summary ||
          typeof summary !== 'object' ||
          typeof summary.total !== 'number' ||
          typeof summary.ok !== 'number' ||
          typeof summary.failed !== 'number' ||
          summary.total !== expectedTotal ||
          summary.ok !== okCount ||
          summary.failed !== failedCount ||
          received !== expectedTotal
        ) {
          throw Error('片源检测汇总无效，请重试')
        }
        finished = true
      }
    },
    () => finished,
  )
  if (!finished) throw Error('片源检测中断，未收到完整结果，请重试')
}

export function createClient(platform: PlatformAdapter, address: string, onUnauthorized: () => void) {
  const endpoint = address.replace(/\/+$/, '')
  const auth = platform.authHeaders?.()
  const token = platform.mediaToken?.()
  const pending = new Set<AbortController>()
  const streams = createStreamSelector(media, platform.credentials)
  let closed = false

  function clearCache() {
    loadFeatured.clear()
    streams.clear()
  }

  function dispose() {
    closed = true
    for (const request of pending) request.abort()
    clearCache()
  }

  async function request<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>) {
    if (closed || signal?.aborted) throw new DOMException('请求已取消', 'AbortError')
    const controller = new AbortController()
    const cancel = () => controller.abort()
    pending.add(controller)
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      return await run(controller.signal)
    } finally {
      pending.delete(controller)
      signal?.removeEventListener('abort', cancel)
    }
  }

  async function fetchApi(
    path: string,
    body: unknown,
    active: AbortSignal,
    options?: { accept?: string; fallbackError?: string },
  ) {
    const hasBody = body !== undefined
    const headers =
      hasBody || options?.accept
        ? {
            ...(hasBody ? { 'Content-Type': 'application/json' } : undefined),
            ...(options?.accept ? { Accept: options.accept } : undefined),
            ...auth,
          }
        : auth
    const response = await fetch(endpoint + '/' + path, {
      method: hasBody ? 'POST' : 'GET',
      headers,
      body: hasBody ? JSON.stringify(body) : undefined,
      credentials: platform.credentials,
      signal: active,
      referrerPolicy: 'no-referrer',
    })
    active.throwIfAborted()
    if (response.status === 401) onUnauthorized()
    if (!response.ok) throw Error((await response.text()).slice(0, 125) || options?.fallbackError || '请求失败')
    return response
  }

  function api<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    return request(signal, async (active) => (await fetchApi(path, body, active)).json())
  }

  function media(url: string, image = false) {
    if (url.startsWith('blob:')) return url
    if (url.startsWith('local:')) {
      const local = parseLocalMedia(url)
      if (!local) throw Error('本地媒体地址无效')
      return endpoint + '/local/' + local.path
    }
    return (
      endpoint +
      (!image && isPlaylist(url) ? '/media/index.m3u8?url=' : '/media?url=') +
      encodeURIComponent(url) +
      (image ? '&image=1' : '') +
      (token ? '&token=' + encodeURIComponent(token) : '')
    )
  }

  async function selectStream(
    urls: string[],
    signal: AbortSignal,
    heights?: ReadonlyMap<string, number>,
    targetHeight?: number,
  ) {
    if (closed || signal.aborted) return
    return request(signal, (active) => streams.selectStream(urls, active, heights, targetHeight))
  }

  async function inspectStream(url: string, signal: AbortSignal): Promise<readonly number[]> {
    if (closed || signal.aborted) return []
    return request(signal, (active) => streams.inspectStream(url, active))
  }

  async function selectDownload(
    urls: string[],
    signal: AbortSignal,
    heights?: ReadonlyMap<string, number>,
    targetHeight?: number,
  ) {
    if (closed || signal.aborted) return
    return request(signal, (active) => streams.selectDownload(urls, active, heights, targetHeight))
  }

  function compatibilityUrl(path: string) {
    if (!/^compat\/[a-f0-9]{32}\/(?:index\.m3u8|video\.mp4)$/.test(path)) throw Error('兼容播放地址无效')
    return endpoint + '/' + path
  }

  async function searchSource(
    source: Source,
    query: string,
    page: number,
    category: number | undefined,
    signal: AbortSignal,
    allowedCategories?: number[],
  ) {
    const params: Record<string, unknown> = { kind: source.kind, url: source.url, query, page, category }
    if (allowedCategories?.length) params.allowedCategories = allowedCategories
    const rows = await api<ApiFilm[]>('search', params, signal)
    return rows.map((row) => ({ ...row, source }))
  }

  async function streamSearch(
    req: StreamSearchRequest,
    handlers: StreamSearchHandlers,
    signal?: AbortSignal,
  ): Promise<StreamSearchResult> {
    if (closed || signal?.aborted) throw new DOMException('请求已取消', 'AbortError')
    const total = req.queries.length
    if (!total) {
      handlers.onDone?.()
      return { batches: [], groups: [], completed: 0, total: 0 }
    }
    return request(signal, async (active) => {
      const batches: StreamBatch[] = []
      let groups: CatalogGroup[] = []
      for (let offset = 0; offset < total; offset += MAX_STREAM_QUERIES) {
        active.throwIfAborted()
        const queries = req.queries.slice(offset, offset + MAX_STREAM_QUERIES)
        const response = await fetchApi(
          'search/stream',
          { ...req, queries, mode: req.mode ?? 'browse' },
          active,
          { accept: 'text/event-stream', fallbackError: '检索请求失败' },
        )

        const publish = (snapshot: CatalogGroup[]) => {
          const merged = groups.length ? mergeCatalogGroups(groups, snapshot) : snapshot
          if (groups.length && snapshot.length && req.mode === 'search')
            merged.sort((a, b) => b.score - a.score)
          const completed = batches.length
          handlers.onGroups?.({ groups: merged, completed, total, final: completed === total })
          return merged
        }
        const finalGroups = await readSearchStream(
          response,
          queries.length,
          active,
          (batch) => {
            const row = { ...batch, index: offset + batch.index }
            batches.push(row)
            handlers.onBatch?.(row)
          },
          publish,
        )
        active.throwIfAborted()
        groups = publish(finalGroups)
      }

      active.throwIfAborted()
      handlers.onDone?.()
      return { batches, groups, completed: total, total }
    })
  }

  function probeSource(url: string, signal?: AbortSignal) {
    return api<SourceTaxonomy>('sources/probe', { kind: 'cms', url }, signal)
  }

  const loadFeatured = createFeaturedLoader({ api, searchSource })
  function resolveLines({ source, key }: Film, signal: AbortSignal) {
    return api<Line[]>('resolve', { kind: source.kind, url: source.url, key }, signal)
  }

  function importSources(url: string, signal: AbortSignal) {
    return api<Source[]>('import', { kind: 'json', url }, signal)
  }

  async function checkSource(kind: RemoteKind, url: string, signal?: AbortSignal) {
    const query = kind === 'archive' ? 'film' : ''
    await api('search', { kind, url, query, page: 1 }, signal)
  }

  async function checkSourcesStream(
    sources: readonly Pick<Source, 'name' | 'kind' | 'url'>[],
    onResult: (result: SourceCheckResult) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    if (closed || signal?.aborted) throw new DOMException('请求已取消', 'AbortError')
    if (!sources.length) return
    await request(signal, async (active) => {
      for (let offset = 0; offset < sources.length; offset += MAX_SOURCE_CHECKS) {
        active.throwIfAborted()
        const chunk = sources
          .slice(offset, offset + MAX_SOURCE_CHECKS)
          .map(({ name, kind, url }) => ({ name, kind, url }))
        const response = await fetchApi('sources/check/stream', { sources: chunk }, active, {
          accept: 'text/event-stream',
          fallbackError: '片源检测请求失败',
        })
        await readSourceCheckStream(response, chunk.length, active, onResult)
      }
    })
  }

  async function downloadJobs(action?: Action) {
    const jobs = await api<Job[]>('downloads', action)
    if (action?.action === 'concurrency') streams.setDownloadLimit(action.limit)
    return jobs
  }

  return {
    platform,
    media,
    selectStream,
    inspectStream,
    selectDownload,
    streamHeights: streams.streamHeights,
    streamVariant: streams.streamVariant,
    invalidateStream: streams.invalidateStream,
    compatibilityUrl,
    searchSource,
    streamSearch,
    probeSource,
    loadFeatured,
    resolveLines,
    importSources,
    checkSource,
    checkSourcesStream,
    downloadJobs,
    clearCache,
    dispose,
  }
}
