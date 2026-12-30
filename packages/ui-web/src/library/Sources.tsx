import { useMemo, useState } from 'react'
import { Activity, Pencil, Plus, RefreshCw, RotateCcw, Square, Trash2 } from 'lucide-react'
import {
  defaultSources,
  isFixedEndpointKind,
  mergeMissingDefaultSources,
  sourceAccess,
  sourceUrlKey,
  type ManagedSource,
} from '@kuritv/core'
import {
  Choices,
  ConfirmDialog,
  Dialog,
  FilterField,
  Icon,
  Switch,
  TriStateSwitch,
  type TriState,
} from '../components'
import { useSourceTaxonomies } from '../discover/useSourceTaxonomies'
import { SourceDialog } from './SourceDialog'
import { matchesSource, sourceHostname, SourceInfo, type SourceHealth } from './SourceInfo'
import type { BatchCheckProgress } from './useSourceHealth'

type SourceFilter = 'all' | 'enabled' | 'cms' | 'm3u' | 'search' | 'direct' | 'proxy'

const FILTER_OPTIONS: readonly (readonly [SourceFilter, string])[] = [
  ['all', '全部'],
  ['enabled', '已启用'],
  ['cms', '点播'],
  ['m3u', '直播'],
  ['search', '仅搜索'],
  ['direct', '大陆直连'],
  ['proxy', '需代理'],
]

const SCOPE_LABELS: Record<SourceFilter, string> = {
  all: '全部片源',
  enabled: '已启用',
  cms: '点播',
  m3u: '直播',
  search: '仅搜索',
  direct: '大陆直连',
  proxy: '需代理',
}

function matchesFilter(source: ManagedSource, filter: SourceFilter) {
  switch (filter) {
    case 'all':
      return true
    case 'enabled':
      return source.enabled
    case 'cms':
      return source.kind === 'cms'
    case 'm3u':
      return source.kind === 'm3u'
    case 'search':
      return isFixedEndpointKind(source.kind)
    case 'direct':
      return sourceAccess(source) === 'direct'
    case 'proxy':
      return sourceAccess(source) === 'proxy'
  }
}

export function Sources({
  sources,
  healthByUrl,
  batchProgress,
  singleCheckingUrls,
  onAdd,
  onUpdate,
  onToggle,
  onSetSourcesEnabled,
  onRemove,
  onRestoreMissing,
  onResetDefaults,
  onCheckSources,
  onCheckSource,
  onStopBatchCheck,
  notify,
}: {
  sources: readonly ManagedSource[]
  healthByUrl: ReadonlyMap<string, SourceHealth>
  batchProgress: BatchCheckProgress | null
  singleCheckingUrls: ReadonlySet<string>
  onAdd: (items: ManagedSource | readonly ManagedSource[]) => void
  onUpdate: (previousUrl: string, next: ManagedSource) => void
  onToggle: (url: string) => void
  onSetSourcesEnabled: (urls: readonly string[], enabled: boolean, scopeLabel?: string) => void
  onRemove: (url: string) => void
  onRestoreMissing: () => number
  onResetDefaults: () => void
  onCheckSources: (targets: readonly ManagedSource[]) => void
  onCheckSource: (target: ManagedSource) => void
  onStopBatchCheck: () => void
  notify: (text: string) => void
}) {
  const [dialog, setDialog] = useState<{ mode: 'add' } | { mode: 'edit'; source: ManagedSource } | null>(
    null,
  )
  const [removeTarget, setRemoveTarget] = useState<ManagedSource>()
  const [showRestore, setShowRestore] = useState(false)
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<SourceFilter>('all')

  const unmappedCmsUrls = useMemo(
    () => sources.filter((s) => s.enabled && s.kind === 'cms' && !s.categories).map((s) => s.url),
    [sources],
  )
  useSourceTaxonomies(unmappedCmsUrls)

  const enabledSources = useMemo(() => sources.filter((s) => s.enabled), [sources])
  const enabledProxyCount = useMemo(
    () => enabledSources.filter((s) => sourceAccess(s) === 'proxy').length,
    [enabledSources],
  )
  const sourceMeta = useMemo(
    () => new Map(sources.map((s) => [s.url, { key: sourceUrlKey(s.url), host: sourceHostname(s.url) }])),
    [sources],
  )
  const visible = useMemo(
    () => sources.filter((s) => matchesFilter(s, filter) && matchesSource(s, query)),
    [sources, filter, query],
  )
  const enabledInView = useMemo(() => visible.filter((s) => s.enabled).length, [visible])
  const errorInView = useMemo(
    () =>
      visible.filter((s) => healthByUrl.get(sourceMeta.get(s.url)?.key ?? sourceUrlKey(s.url))?.status === 'error')
        .length,
    [visible, healthByUrl, sourceMeta],
  )
  const scopeLabel = query.trim() ? '筛选结果' : SCOPE_LABELS[filter]
  const allEnabledInView = visible.length > 0 && enabledInView === visible.length
  const masterState: TriState = allEnabledInView ? 'true' : enabledInView > 0 ? 'mixed' : 'false'
  const masterActionLabel = allEnabledInView
    ? `关闭当前全部 ${visible.length} 个片源`
    : `启用当前全部 ${visible.length} 个片源`
  const isBatchChecking = batchProgress !== null
  const missingCount = useMemo(() => mergeMissingDefaultSources(sources).added, [sources])

  return (
    <div className="content page narrow library">
      <div className="section-head flex-wrap gap-y-3">
        <h1 className="m-0">片源管理</h1>
        <div className="row">
          <button type="button" className="secondary" onClick={() => setShowRestore(true)}>
            <RotateCcw size={15} aria-hidden />
            恢复默认
          </button>
          <button type="button" className="primary small" onClick={() => setDialog({ mode: 'add' })}>
            <Plus size={18} aria-hidden />
            添加片源
          </button>
        </div>
      </div>

      <div className="source-toolbar -mt-2.5 mb-3 flex items-center justify-between gap-4 text-[14px] text-muted max-[760px]:flex-wrap">
        <p>
          已启用 {enabledSources.length} / {sources.length} 个片源
          {enabledProxyCount > 0 && ` · 含 ${enabledProxyCount} 个需代理`}
          {enabledSources.length > 20 && ' · 启用过多可能减慢搜索与翻页'} · 搜索词会发送至启用的片源
        </p>
        <FilterField
          placeholder="筛选名称或域名"
          aria-label="筛选片源"
          value={query}
          onChange={setQuery}
        />
      </div>

      <div className="filter-row-scroll source-filters mb-4 overflow-x-auto overflow-y-hidden">
        <Choices
          variant="facets"
          label="筛选条件"
          items={FILTER_OPTIONS}
          value={filter}
          onChoose={(next) => setFilter(next)}
        />
      </div>

      {visible.length > 0 ? (
        <div className="source-list group-list divide-y divide-line">
          <div className="source-list-header flex flex-wrap items-center justify-between gap-x-3 gap-y-2 bg-white/[0.02] px-5 py-2.5 max-[590px]:px-4">
            <div className="source-scope-summary flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13px] text-muted tabular-nums">
              <span>
                {scopeLabel} · 已启用 {enabledInView} / {visible.length}
              </span>
              {batchProgress && (
                <span>
                  · 检测中 {batchProgress.checked}/{batchProgress.total}
                </span>
              )}
              {errorInView > 0 && <span className="text-danger">· {errorInView} 个异常</span>}
            </div>
            <div className="source-header-actions ml-auto flex shrink-0 items-center gap-1">
              <button
                type="button"
                className="source-header-action"
                data-active={isBatchChecking || undefined}
                disabled={!isBatchChecking && visible.length === 0}
                onClick={() => {
                  if (isBatchChecking) onStopBatchCheck()
                  else onCheckSources(visible)
                }}
              >
                {isBatchChecking ? <Square size={12} aria-hidden /> : <Activity size={14} aria-hidden />}
                {isBatchChecking ? '停止检测' : '一键检测'}
              </button>
              <div className="ml-1.5 flex items-center">
                <TriStateSwitch
                  className="source-master-switch"
                  label={masterActionLabel}
                  tip={masterActionLabel}
                  state={masterState}
                  onChange={() =>
                    onSetSourcesEnabled(
                      visible.map((s) => s.url),
                      !allEnabledInView,
                      scopeLabel,
                    )
                  }
                />
              </div>
            </div>
          </div>
          {visible.map((s) => {
            const meta = sourceMeta.get(s.url)
            const key = meta?.key ?? sourceUrlKey(s.url)
            const health = healthByUrl.get(key)
            const isChecking = health?.status === 'checking'
            const isSingleChecking = singleCheckingUrls.has(key)
            return (
              <div
                className="source-row flex items-center gap-3 px-5 py-3 transition-colors hover:bg-white/4 max-[590px]:px-4"
                data-disabled={!s.enabled || undefined}
                key={s.url}
              >
                <SourceInfo source={s} host={meta?.host} health={health} />
                <div className="source-actions flex shrink-0 items-center gap-1">
                  <Icon
                    icon={RefreshCw}
                    label={'检测 ' + s.name}
                    size={16}
                    aria-busy={isChecking || undefined}
                    disabled={isChecking && !isSingleChecking}
                    className={isChecking ? 'source-checking' : undefined}
                    onClick={() => onCheckSource(s)}
                  />
                  <Icon
                    icon={Pencil}
                    label={'编辑 ' + s.name}
                    size={16}
                    onClick={() => setDialog({ mode: 'edit', source: s })}
                  />
                  <Icon
                    icon={Trash2}
                    label={'移除 ' + s.name}
                    size={16}
                    onClick={() => setRemoveTarget(s)}
                  />
                  <div className="ml-1.5 flex items-center">
                    <Switch name={s.name} checked={s.enabled} onChange={() => onToggle(s.url)} />
                  </div>
                </div>
              </div>
            )
          })}
        </div>
      ) : sources.length === 0 ? (
        <div role="status" className="my-6 flex flex-wrap items-center gap-3 text-[14px] text-muted">
          <span>当前没有片源，可添加片源或恢复默认片源列表。</span>
          <button
            type="button"
            className="secondary"
            onClick={() => {
              onResetDefaults()
              setFilter('all')
              setQuery('')
            }}
          >
            恢复默认片源
          </button>
        </div>
      ) : (
        <div role="status" className="my-4 flex flex-wrap items-center gap-3 text-[14px] text-muted">
          <span>没有匹配的片源</span>
          {batchProgress && (
            <button
              type="button"
              className="source-header-action"
              data-active="true"
              onClick={onStopBatchCheck}
            >
              <Square size={12} aria-hidden />
              停止检测 ({batchProgress.checked}/{batchProgress.total})
            </button>
          )}
        </div>
      )}

      <footer className="source-credit mt-6 text-[13px] leading-[1.8] text-muted">
        <p>第三方片源的可用性与播放权限以提供方为准，请仅播放和保存已获授权的内容。</p>
      </footer>

      {removeTarget && (
        <ConfirmDialog
          title="移除片源"
          confirmLabel="确认移除"
          onCancel={() => setRemoveTarget(undefined)}
          onConfirm={() => {
            onRemove(removeTarget.url)
            setRemoveTarget(undefined)
          }}
        >
          <p>
            移除“{removeTarget.name}”后，该片源将不再参与搜索与频道加载。观看记录与下载文件会保留；需要时可通过「恢复默认」找回默认片源。
          </p>
        </ConfirmDialog>
      )}

      {showRestore && (
        <Dialog title="恢复默认片源" onClose={() => setShowRestore(false)}>
          <p>
            {missingCount > 0
              ? `当前共有 ${sources.length} 个片源，默认片源库包含 ${defaultSources.length} 个片源，其中 ${missingCount} 个尚未在当前列表中。补充缺失项会保留你已修改和新增的片源；重置将替换当前全部片源并移除自定义片源，观看记录与下载文件会保留。`
              : `当前列表已包含全部 ${defaultSources.length} 个默认片源。重置将恢复默认名称、地址与启停状态，并移除自定义片源，观看记录与下载文件会保留。`}
          </p>
          <div className="row end flex-wrap">
            <button type="button" className="secondary" onClick={() => setShowRestore(false)}>
              取消
            </button>
            <button
              type="button"
              className="danger"
              onClick={() => {
                onResetDefaults()
                setFilter('all')
                setQuery('')
                setShowRestore(false)
              }}
            >
              {missingCount > 0 ? '重置为默认列表' : '确认重置'}
            </button>
            {missingCount > 0 && (
              <button
                type="button"
                className="primary small"
                onClick={() => {
                  onRestoreMissing()
                  setShowRestore(false)
                }}
              >
                补充缺失默认片源 ({missingCount})
              </button>
            )}
          </div>
        </Dialog>
      )}

      <SourceDialog
        open={dialog !== null}
        editing={dialog?.mode === 'edit' ? dialog.source : undefined}
        all={sources}
        onClose={() => setDialog(null)}
        onAdd={(items) => {
          onAdd(items)
          setQuery('')
          setFilter('all')
          const hasProxy = items.some((item) => sourceAccess(item) === 'proxy')
          if (items.length === 1 && hasProxy) {
            notify(`已添加「${items[0].name}」· 中国大陆需通过代理网络访问`)
          } else {
            notify(items.length > 1 ? `已添加 ${items.length} 个片源` : '已添加片源')
          }
        }}
        onSave={(previousUrl, next) => {
          onUpdate(previousUrl, next)
          notify('已保存片源修改')
        }}
      />
    </div>
  )
}
