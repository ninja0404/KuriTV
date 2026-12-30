import { AlertCircle, Globe } from 'lucide-react'
import { sourceAccess, type Source } from '@kuritv/core'

export type SourceHealth =
  | { status: 'checking' }
  | { status: 'ok'; latencyMs: number }
  | { status: 'error'; error: string }

export function sourceTypeLabel(source: Source) {
  if (source.kind === 'm3u') return '直播'
  if (source.kind === 'cms') return '点播'
  return '仅搜索'
}

export function sourceHostname(url: string) {
  try {
    return new URL(url).hostname
  } catch {
    return url
  }
}

export function matchesSource(source: Source, query: string) {
  const term = query.trim().toLowerCase()
  if (!term) return true
  return (source.name + ' ' + sourceHostname(source.url)).toLowerCase().includes(term)
}

export function SourceInfo({
  source,
  host: precomputedHost,
  health,
}: {
  source: Source
  host?: string
  health?: SourceHealth
}) {
  const type = sourceTypeLabel(source)
  const host = precomputedHost ?? sourceHostname(source.url)
  const proxy = sourceAccess(source) === 'proxy'
  const metaBase = proxy ? `${type} · ${host}` : `${type} · 大陆直连 · ${host}`
  return (
    <span className="label source-info grid min-w-0 flex-1 gap-[3px]">
      <span className="flex min-w-0 items-center gap-2">
        <strong className="truncate font-[550]" title={source.name}>
          {source.name}
        </strong>
        {proxy && (
          <span
            className="source-proxy-badge relative inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-selected-line bg-[var(--selected-fill)] px-1.5 py-[1px] text-[11.5px] font-medium leading-[1.4] text-selected-text"
            data-tip="该片源在中国大陆无法直连，启用后需通过代理网络（如 TUN 模式）或海外节点访问"
          >
            <Globe size={12} aria-hidden />
            需代理
          </span>
        )}
        {health?.status === 'error' && (
          <span
            className="source-error-badge relative inline-flex shrink-0 items-center gap-1 rounded-[6px] border border-[color-mix(in_srgb,var(--danger)_36%,transparent)] bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] px-1.5 py-[1px] text-[11.5px] font-medium leading-[1.4] text-danger"
            data-tip={health.error}
          >
            <AlertCircle size={13} aria-hidden />
            不可用
          </span>
        )}
      </span>
      <small className="truncate tabular-nums">
        {metaBase}
        {health?.status === 'checking' && ' · 检测中…'}
        {health?.status === 'ok' && ` · 可用 · ${health.latencyMs} ms`}
      </small>
      {health?.status === 'error' && (
        <small className="source-health-error text-[12.5px] leading-snug text-danger break-words">
          检测失败：{health.error}
        </small>
      )}
      {proxy && (
        <small className="source-proxy-note text-[12.5px] leading-snug text-muted">
          中国大陆无法直连，需代理网络或海外节点访问
        </small>
      )}
    </span>
  )
}
