import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  ChevronRight,
  Database,
  Download,
  ExternalLink,
  Globe,
  HardDrive,
  History,
  Info,
  Keyboard,
  LoaderCircle,
  LogOut,
  Play,
  RefreshCw,
  RotateCw,
  Trash2,
  Upload,
} from 'lucide-react'
import {
  bytes,
  downloadLimitPresets,
  readable,
  speeds,
  type DownloadLimit,
  type NodeStatus,
  type Prefs,
  type StorageUsage,
} from '@kuritv/core'
import { moveButtonFocus, Select, Switch, type SelectOption } from '../components'
import { cn } from '../lib/cn'
import { prefersReducedMotion } from '../lib/motion'
import { isMac, useRuntime } from '../runtime'
import type { AppUpdaterController } from './useAppUpdater'
import { UpdateProgressBar, updateProgressMetrics } from './UpdateProgressBar'

const UNLIMITED_OPTION = 'unlimited'
const PRESERVED_QUERY_KEYS = new Set(['downloads', 'node', 'page'])
const speedOptions: readonly SelectOption<number>[] = speeds.map((n) => ({ value: n, label: `${n}×` }))
const taskCountOptions: readonly SelectOption<string>[] = downloadLimitPresets.map((limit) => ({
  value: limit === null ? UNLIMITED_OPTION : String(limit),
  label: limit === null ? '无限制' : `${limit} 个任务`,
}))

function toTaskCountValue(limit: DownloadLimit): string {
  return limit === null ? UNLIMITED_OPTION : String(limit)
}

function fromTaskCountValue(value: string): DownloadLimit {
  return value === UNLIMITED_OPTION ? null : Number(value)
}

const SHORTCUTS: readonly (readonly [string, ...string[]])[] = [
  ['播放 / 暂停', '空格'],
  ['快退 / 快进 10 秒', '←', '→'],
  ['暂停时微调进度', ',', '.'],
  ['调整倍速', '[', ']'],
  ['设置循环起止点', 'A', 'B'],
  ['下一集', 'N'],
  ['调整音量', '↑', '↓'],
  ['静音', 'M'],
  ['全屏', 'F'],
  ['关闭面板、退出全屏或返回', 'Esc'],
]

type Preference = {
  value: DownloadLimit
  disabled?: boolean
  onChange: (value: DownloadLimit) => void
}

const sectionIcons = {
  playback: Play,
  privacy: History,
  sources: Database,
  'node-data': HardDrive,
  shortcuts: Keyboard,
  about: Info,
}

type SectionId = keyof typeof sectionIcons

function SettingSection({ id, title, children }: { id: SectionId; title: string; children: ReactNode }) {
  return (
    <section
      id={`settings-${id}`}
      data-settings-section={id}
      aria-labelledby={`settings-${id}-heading`}
      className="scroll-mt-3 max-[820px]:scroll-mt-[54px]"
    >
      <h2 id={`settings-${id}-heading`} tabIndex={-1} className="group-heading outline-none">
        {title}
      </h2>
      <div className="settings-list divide-y divide-line">{children}</div>
    </section>
  )
}

type SettingRowProps = {
  title: ReactNode
  label?: string
  description?: string
} & ({ control: ReactNode } | { select: ReactNode } | { checked: boolean; onChange: () => void })

function SettingRow(props: SettingRowProps) {
  const { title, label, description } = props
  const toggle = 'checked' in props
  const standalone = 'control' in props
  const Row = standalone ? 'div' : 'label'
  const switchName = label ?? (typeof title === 'string' ? title : '')
  return (
    <Row className={cn('setting-row', description && 'with-description', standalone && 'flex-wrap')}>
      <span className={cn('flex-1', (!standalone || !description) && 'min-w-0')}>
        <span className="block">{title}</span>
        {description && (
          <span className="mt-1 block text-[13px] leading-relaxed text-muted">{description}</span>
        )}
      </span>
      {toggle ? (
        <Switch name={switchName} checked={props.checked} onChange={props.onChange} />
      ) : 'select' in props ? (
        props.select
      ) : (
        <div className="max-w-full shrink-0">{props.control}</div>
      )}
    </Row>
  )
}

function StorageOverview({
  usage,
  loading,
}: {
  usage: StorageUsage | null
  loading: boolean
}) {
  const cacheBytes = usage?.cacheBytes ?? 0
  const downloadsBytes = usage?.downloadsBytes ?? 0
  const total = cacheBytes + downloadsBytes
  const downloadsPct = total > 0 ? (downloadsBytes / total) * 100 : 0
  const cachePct = total > 0 ? (cacheBytes / total) * 100 : 0
  return (
    <div className="py-4" aria-label="本地存储空间概览">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-[14.5px] font-medium text-[#f5f5f8]">本地存储占用</span>
        <span className="text-[14px] font-semibold text-[#f5f5f8] tabular-nums">
          {loading ? '计算中…' : bytes(total)}
        </span>
      </div>
      <div
        className="mt-2.5 flex h-2 w-full gap-0.5 overflow-hidden rounded-full bg-white/[0.08]"
        role="presentation"
      >
        {downloadsBytes > 0 && (
          <span
            className="h-full min-w-[6px] rounded-full bg-accent transition-[width] duration-[420ms] ease-spring"
            style={{ width: `${downloadsPct}%` }}
          />
        )}
        {cacheBytes > 0 && (
          <span
            className="h-full min-w-[6px] rounded-full bg-[#60a5fa] transition-[width] duration-[420ms] ease-spring"
            style={{ width: `${cachePct}%` }}
          />
        )}
      </div>
      <div className="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-1 text-[12.5px] text-muted tabular-nums">
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-full bg-accent" />
          离线下载 {loading ? '…' : bytes(downloadsBytes)}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span aria-hidden className="size-2 rounded-full bg-[#60a5fa]" />
          应用缓存 {loading ? '…' : bytes(cacheBytes)}
        </span>
      </div>
    </div>
  )
}

function AboutUpdateCard({
  runtimeLabel,
  appVersion,
  prefs,
  updater,
}: {
  runtimeLabel: string
  appVersion: string
  prefs: Prefs
  updater?: AppUpdaterController
}) {
  const updateState = updater?.supported ? updater.state : null
  const phase = updateState?.phase ?? 'idle'
  const release = updateState?.release
  const { percent } = updateProgressMetrics(updateState?.progress)
  const skipped = Boolean(release && prefs.skippedUpdateVersion === release.version)

  let statusLine: ReactNode = null
  if (updater?.supported && updateState) {
    if (phase === 'ready' && release) {
      statusLine = (
        <div className="mt-1 text-[13px] font-medium text-accent">
          新版本 v{release.version} 已下载就绪，重启后自动覆盖安装
        </div>
      )
    } else if (phase === 'downloading' && release) {
      statusLine = (
        <div className="mt-1 text-[13px] text-muted tabular-nums">
          正在下载 v{release.version}
          {percent !== null ? ` · ${percent}%` : ''}
        </div>
      )
    } else if (phase === 'available' && release) {
      statusLine = (
        <div className="mt-1 text-[13px] font-medium text-accent">
          发现新版本 v{release.version}
          {skipped ? '（已跳过）' : ''}
        </div>
      )
    } else if (phase === 'checking') {
      statusLine = <div className="mt-1 text-[13px] text-muted">正在检查更新…</div>
    } else if (phase === 'up-to-date') {
      statusLine = <div className="mt-1 text-[13px] text-muted">当前已是最新版本</div>
    } else if (!updateState.configured) {
      statusLine = (
        <div className="mt-1 text-[13px] text-muted">
          当前构建未配置发布签名公钥，暂不支持自动更新，可前往发布页下载
        </div>
      )
    }
  }

  return (
    <div className="py-4">
      <div className="setting-row flex-wrap py-0">
        <div className="flex min-w-0 items-center gap-4">
          <img src="/mark.svg" alt="" className="size-10 shrink-0 object-contain" draggable={false} />
          <div className="min-w-0">
            <div className="font-semibold">KuriTV</div>
            <small className="tabular-nums">
              {runtimeLabel}
              {appVersion ? ` · v${appVersion}` : ''}
            </small>
            {statusLine}
          </div>
        </div>

        {updater?.supported && (
          <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
            {phase === 'ready' ? (
              <>
                <button type="button" className="secondary" onClick={updater.openDialog}>
                  查看详情
                </button>
                <button
                  type="button"
                  className="primary small"
                  disabled={updater.installing}
                  onClick={() => void updater.installAndRelaunch()}
                >
                  {updater.installing ? (
                    <LoaderCircle size={15} className="spin" aria-hidden />
                  ) : (
                    <RotateCw size={15} aria-hidden />
                  )}
                  {updater.installing ? '正在安装…' : '重启并更新'}
                </button>
              </>
            ) : phase === 'available' ? (
              <button type="button" className="primary small" onClick={updater.openDialog}>
                查看更新
              </button>
            ) : phase === 'downloading' ? (
              <button type="button" className="secondary" onClick={updater.openDialog}>
                查看进度
              </button>
            ) : phase === 'checking' ? (
              <button type="button" className="secondary" disabled>
                <LoaderCircle size={15} className="spin" aria-hidden />
                检查中…
              </button>
            ) : updateState && !updateState.configured ? (
              <button type="button" className="secondary" onClick={() => void updater.openReleases()}>
                <ExternalLink size={15} aria-hidden />
                前往发布页
              </button>
            ) : (
              <>
                {phase === 'error' && (
                  <button type="button" className="secondary" onClick={() => void updater.openReleases()}>
                    <ExternalLink size={15} aria-hidden />
                    发布页
                  </button>
                )}
                <button type="button" className="secondary" onClick={() => void updater.checkManually()}>
                  <RefreshCw size={15} aria-hidden />
                  检查更新
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {updater?.supported && phase === 'downloading' && (
        <UpdateProgressBar progress={updateState?.progress} variant="inline" />
      )}

      {updater?.supported && phase === 'error' && updateState?.error && (
        <p className="error m-0 mt-2.5 leading-relaxed" role="alert">
          {updateState.error}
        </p>
      )}
    </div>
  )
}

export function Settings({
  prefs,
  downloadLimit,
  updater,
  set,
  navigate,
  nodeStatus,
  onSwitchNode,
  onLogoutNode,
  onExportData,
  onImportData,
  notify,
}: {
  prefs: Prefs
  downloadLimit?: Preference
  updater?: AppUpdaterController
  set: (p: Prefs) => void
  navigate: (page: string) => void
  nodeStatus?: NodeStatus
  onSwitchNode?: (address: string) => Promise<void>
  onLogoutNode?: () => Promise<void>
  onExportData?: () => void
  onImportData?: (file: File) => void
  notify?: (text: string) => void
}) {
  const client = useRuntime()
  const { platform } = client
  const queryClient = useQueryClient()
  const [nodeInput, setNodeInput] = useState(platform.node?.getAddress() ?? '')
  const [switching, setSwitching] = useState(false)
  const [storageUsage, setStorageUsage] = useState<StorageUsage | null>(null)
  const [loadingStorage, setLoadingStorage] = useState(Boolean(platform.storage))
  const [clearingCache, setClearingCache] = useState(false)
  const [activeSection, setActiveSection] = useState<SectionId>('playback')
  const rootRef = useRef<HTMLDivElement>(null)
  const navScrollRef = useRef<HTMLDivElement>(null)
  const backupInput = useRef<HTMLInputElement>(null)
  const scrollLockUntilRef = useRef(0)

  const showNode = Boolean(platform.node)
  const showBackup = Boolean(onExportData || onImportData)
  const runtimeLabel = platform.id === 'desktop' ? '桌面端' : '网页端'
  const appVersion = updater?.state?.currentVersion || platform.appVersion || ''

  const labels = {
    playback: '播放',
    privacy: '历史记录',
    sources: downloadLimit ? '片源与下载' : '片源',
    'node-data': showNode ? '节点与存储' : '存储与数据',
    shortcuts: '快捷键',
    about: '关于 KuriTV',
  }
  const navItems = useMemo(() => Object.keys(sectionIcons) as SectionId[], [])

  const refreshStorage = useCallback(async () => {
    if (!platform.storage) return
    setLoadingStorage(true)
    try {
      setStorageUsage(await platform.storage.usage())
    } catch {
      setStorageUsage(null)
    } finally {
      setLoadingStorage(false)
    }
  }, [platform.storage])

  useEffect(() => {
    void refreshStorage()
  }, [refreshStorage])

  async function handleClearCache() {
    if (clearingCache) return
    setClearingCache(true)
    try {
      client.clearCache()
      queryClient.removeQueries({
        predicate: (query) => !PRESERVED_QUERY_KEYS.has(String(query.queryKey[0])),
      })
      if (platform.storage) {
        const result = await platform.storage.clearCache()
        setStorageUsage(result.usage)
        notify?.(result.freedBytes > 0 ? `已清理 ${bytes(result.freedBytes)} 缓存` : '已清理应用缓存')
      } else {
        notify?.('已清理应用缓存')
      }
    } catch (e) {
      notify?.(readable(e))
    } finally {
      setClearingCache(false)
    }
  }

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const scroller = root.closest<HTMLElement>('.scroll')

    const syncActive = () => {
      if (Date.now() < scrollLockUntilRef.current) return
      const sections = Array.from(root.querySelectorAll<HTMLElement>('[data-settings-section]'))
      if (!sections.length) return

      const scrollerRect = scroller?.getBoundingClientRect()
      const viewportTop = scrollerRect ? scrollerRect.top : 0
      const navHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nav')) || 74
      const compact = window.innerWidth <= 820
      const anchor = viewportTop + navHeight + (compact ? 128 : 88)

      if (scroller && scroller.scrollHeight > scroller.clientHeight + 8) {
        const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 24
        if (atBottom) {
          const last = sections[sections.length - 1].dataset.settingsSection as SectionId | undefined
          if (last) setActiveSection(last)
          return
        }
      }

      let current = sections[0].dataset.settingsSection as SectionId
      for (const section of sections) {
        if (section.getBoundingClientRect().top <= anchor) {
          const id = section.dataset.settingsSection as SectionId | undefined
          if (id) current = id
        } else {
          break
        }
      }
      setActiveSection(current)
    }

    syncActive()
    const target: EventTarget = scroller ?? window
    target.addEventListener('scroll', syncActive, { passive: true })
    window.addEventListener('resize', syncActive, { passive: true })
    return () => {
      target.removeEventListener('scroll', syncActive)
      window.removeEventListener('resize', syncActive)
    }
  }, [navItems])

  useEffect(() => {
    const el = navScrollRef.current
    if (!el) return
    const active = el.querySelector<HTMLElement>('button[aria-current="location"]')
    if (!active) return
    const reveal = () => {
      if (el.scrollWidth <= el.clientWidth + 1) return
      const container = el.getBoundingClientRect()
      const item = active.getBoundingClientRect()
      if (item.left >= container.left + 16 && item.right <= container.right - 16) return
      const left = el.scrollLeft + item.left - container.left - (el.clientWidth - item.width) / 2
      el.scrollTo({ left, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
    }
    const observer = new ResizeObserver(reveal)
    observer.observe(el)
    observer.observe(active)
    return () => observer.disconnect()
  }, [activeSection, navItems])

  function jumpTo(id: SectionId, keyboard: boolean) {
    setActiveSection(id)
    const section = rootRef.current?.querySelector<HTMLElement>(`[data-settings-section="${id}"]`)
    if (!section) return
    const reduced = prefersReducedMotion()
    scrollLockUntilRef.current = Date.now() + (keyboard || reduced ? 60 : 450)
    if (keyboard) section.querySelector('h2')?.focus({ preventScroll: true })
    section.scrollIntoView({ behavior: keyboard || reduced ? 'auto' : 'smooth', block: 'start' })
  }

  async function applyNode(next: string) {
    if (!onSwitchNode || switching) return
    setSwitching(true)
    try {
      await onSwitchNode(next)
      setNodeInput(platform.node?.getAddress() ?? '')
    } catch (e) {
      notify?.(readable(e))
    } finally {
      setSwitching(false)
    }
  }

  return (
    <div ref={rootRef} className="content page narrow library">
      <h1 className="mb-6">设置</h1>

      <div className="grid grid-cols-[184px_minmax(0,1fr)] items-start gap-[clamp(40px,5vw,76px)] max-[820px]:grid-cols-1 max-[820px]:gap-5">
        <div
          role="navigation"
          aria-label="设置分组"
          className={cn(
            'settings-nav sticky top-[calc(var(--nav)+64px)]',
            'max-[820px]:top-[calc(var(--nav)+44px)] max-[820px]:z-3 max-[820px]:-mx-[var(--gutter)] max-[820px]:border-b max-[820px]:border-white/[0.06] max-[820px]:bg-[var(--base)]/92 max-[820px]:px-[var(--gutter)] max-[820px]:py-2 max-[820px]:backdrop-blur-md',
          )}
        >
          <div
            ref={navScrollRef}
            className="settings-nav-scroll max-[820px]:overflow-x-auto max-[820px]:overflow-y-hidden"
          >
            <div
              onKeyDown={moveButtonFocus}
              className="flex flex-col gap-1 max-[820px]:w-max max-[820px]:flex-row max-[820px]:items-center max-[820px]:gap-1.5 max-[820px]:px-0.5"
            >
              {navItems.map((id) => {
                const Glyph = id === 'node-data' && showNode ? Globe : sectionIcons[id]
                const current = activeSection === id
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={current ? 'location' : undefined}
                    className={cn(
                      'flex h-10 w-full items-center justify-start gap-3 rounded-choice px-3 text-[14px] whitespace-nowrap transition-[background-color,border-color,color] duration-150',
                      'max-[820px]:h-8 max-[820px]:w-auto max-[820px]:px-3 max-[820px]:text-[13px] max-[820px]:focus-visible:outline-offset-0',
                      current
                        ? 'bg-light font-semibold text-white'
                        : 'bg-transparent font-medium text-muted hover:bg-white/[0.05] hover:text-white',
                    )}
                    aria-controls={`settings-${id}`}
                    onClick={(event) => jumpTo(id, event.detail === 0)}
                  >
                    <Glyph size={15} aria-hidden className={cn(current ? 'text-accent' : 'text-muted/90')} />
                    <span>{labels[id]}</span>
                    {id === 'about' && updater?.hasBadge && (
                      <span
                        aria-hidden
                        className="ml-auto size-[7px] shrink-0 rounded-full bg-accent max-[820px]:ml-0.5"
                      />
                    )}
                  </button>
                )
              })}
            </div>
          </div>
        </div>

        <div className="flex min-w-0 flex-col gap-9 pb-4 max-[820px]:gap-6">
          <SettingSection id="playback" title={labels.playback}>
            <SettingRow
              title="默认倍速"
              select={
                <Select
                  ariaLabel="默认倍速"
                  align="end"
                  value={prefs.speed}
                  options={speedOptions}
                  onChange={(speed) => set({ ...prefs, speed })}
                />
              }
            />
            <SettingRow
              title="自动播放下一集"
              checked={prefs.autoNext ?? true}
              onChange={() => set({ ...prefs, autoNext: !(prefs.autoNext ?? true) })}
            />
            <SettingRow
              title="从上次位置继续播放"
              checked={prefs.resume ?? true}
              onChange={() => set({ ...prefs, resume: !(prefs.resume ?? true) })}
            />
          </SettingSection>

          <SettingSection id="privacy" title={labels.privacy}>
            <SettingRow
              title="记录观看历史"
              description="在本地保存观看进度，用于首页「继续观看」"
              checked={prefs.remember ?? true}
              onChange={() => set({ ...prefs, remember: !(prefs.remember ?? true) })}
            />
            <SettingRow
              title="记录搜索历史"
              checked={prefs.rememberSearch ?? true}
              onChange={() => set({ ...prefs, rememberSearch: !(prefs.rememberSearch ?? true) })}
            />
          </SettingSection>

          <SettingSection id="sources" title={labels.sources}>
            <button
              type="button"
              className="setting-row w-full text-left"
              onClick={() => navigate('片源管理')}
            >
              管理片源
              <ChevronRight size={16} className="text-muted" aria-hidden />
            </button>
            {downloadLimit && (
              <SettingRow
                title="同时下载任务数"
                description="跨片源自动分流提速，单站连接受限流保护；选「无限制」可同时调度全部任务。"
                select={
                  <Select
                    ariaLabel="同时下载"
                    align="end"
                    value={toTaskCountValue(downloadLimit.value)}
                    disabled={downloadLimit.disabled}
                    options={taskCountOptions}
                    onChange={(next) => downloadLimit.onChange(fromTaskCountValue(next))}
                  />
                }
              />
            )}
          </SettingSection>

          <SettingSection id="node-data" title={labels['node-data']}>
            {platform.downloads && platform.storage && (
              <StorageOverview usage={storageUsage} loading={loadingStorage} />
            )}

              <SettingRow
                title={
                  <span className="inline-flex flex-wrap items-baseline gap-2">
                    <span>应用缓存</span>
                    {platform.storage && (
                      <span className="text-[13px] font-normal text-muted tabular-nums">
                        {loadingStorage ? '计算中…' : bytes(storageUsage?.cacheBytes ?? 0)}
                      </span>
                    )}
                  </span>
                }
                description={
                  platform.downloads
                    ? '包含海报图片与网络缓存、临时转码文件及片源探测缓存；清理不影响收藏、历史、片源设置与已下载视频。'
                    : storageUsage?.browserEstimateBytes
                      ? `包含片源搜索、榜单与清晰度探测缓存（当前站点浏览器总存储约 ${bytes(storageUsage.browserEstimateBytes)}，浏览器图片缓存请在浏览器设置中清理）；清理不影响收藏与历史记录。`
                      : '包含片源搜索、榜单与清晰度探测缓存；清理不影响收藏、历史与片源设置。'
                }
                control={
                  <button
                    type="button"
                    className="secondary"
                    disabled={clearingCache}
                    onClick={() => void handleClearCache()}
                  >
                    <Trash2 size={15} aria-hidden />
                    {clearingCache ? '清理中…' : '清理缓存'}
                  </button>
                }
              />

              {platform.downloads && (
                <SettingRow
                  title={
                    <span className="inline-flex flex-wrap items-baseline gap-2">
                      <span>离线下载</span>
                      {platform.storage && (
                        <span className="text-[13px] font-normal text-muted tabular-nums">
                          {loadingStorage ? '计算中…' : bytes(storageUsage?.downloadsBytes ?? 0)}
                        </span>
                      )}
                    </span>
                  }
                  description="离线视频保存在本地下载目录，清理缓存不会删除已下载影片。"
                  control={
                    <button
                      type="button"
                      className="secondary"
                      onClick={() => navigate('下载管理')}
                    >
                      管理下载
                    </button>
                  }
                />
              )}

              {showNode && (
                <div className="py-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[14.5px] font-medium leading-snug text-[#f5f5f8]">连接节点</div>
                      <p className="mt-0.5 text-[12.5px] leading-relaxed text-muted text-pretty">
                        地址留空时使用当前站点的节点。
                      </p>
                    </div>
                    {nodeStatus?.info && (
                      <span className="inline-flex max-w-full items-center gap-2 text-[13px] text-muted tabular-nums [overflow-wrap:anywhere]">
                        <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-emerald-400" />
                        {nodeStatus.info.name} · v{nodeStatus.info.version}
                      </span>
                    )}
                  </div>
                  <form
                    className="mt-3.5 flex flex-wrap items-center gap-2.5"
                    onSubmit={(e) => {
                      e.preventDefault()
                      void applyNode(nodeInput.trim())
                    }}
                  >
                    <input
                      type="url"
                      spellCheck={false}
                      autoCapitalize="off"
                      aria-label="节点地址"
                      placeholder="默认同源 (/api) 或 https://node.example.com"
                      className="h-[38px] min-w-0 flex-[1_1_240px] rounded-action border border-[#ffffff1f] bg-base px-3 text-[14px] text-[#f5f5f8] shadow-[inset_0_1px_3px_#0002] transition-[border-color,background-color,box-shadow] duration-150 hover:border-[#ffffff38] focus:border-focus focus:shadow-[0_0_0_3px_var(--selected-fill)]"
                      value={nodeInput}
                      onChange={(e) => setNodeInput(e.target.value)}
                    />
                    <button className="primary small" disabled={switching}>
                      {switching ? '连接中…' : '切换节点'}
                    </button>
                    {nodeStatus?.authRequired && nodeStatus.authenticated && onLogoutNode && (
                      <button type="button" className="secondary" onClick={() => void onLogoutNode()}>
                        <LogOut size={15} aria-hidden />
                        锁定
                      </button>
                    )}
                  </form>
                </div>
              )}

              {showBackup && (
                <SettingRow
                  title="导入与导出"
                  description={
                    onImportData
                      ? '导入将替换设置、片源和在线记录，保留本机文件的观看记录与收藏。'
                      : '将设置、片源、收藏与观看历史导出为本地 JSON 文件。'
                  }
                  control={
                    <div className="flex flex-wrap items-center gap-2">
                      {onExportData && (
                        <button type="button" className="secondary" onClick={onExportData}>
                          <Download size={15} aria-hidden />
                          导出 JSON
                        </button>
                      )}
                      {onImportData && (
                        <>
                          <button
                            type="button"
                            className="secondary"
                            onClick={() => backupInput.current?.click()}
                          >
                            <Upload size={15} aria-hidden />
                            导入备份
                          </button>
                          <input
                            ref={backupInput}
                            type="file"
                            accept="application/json,.json"
                            hidden
                            onChange={(e) => {
                              const file = e.target.files?.[0]
                              if (file) onImportData(file)
                              e.target.value = ''
                            }}
                          />
                        </>
                      )}
                    </div>
                  }
                />
              )}
          </SettingSection>

          <SettingSection id="shortcuts" title={labels.shortcuts}>
            <dl className="m-0 grid grid-cols-2 gap-x-8 py-1.5 max-[640px]:grid-cols-1">
              {(platform.id === 'desktop'
                ? [...SHORTCUTS, ['返回上一级', isMac ? '⌘ [' : 'Alt ←']]
                : SHORTCUTS
              ).map(([desc, ...keys]) => (
                <div
                  key={desc}
                  className="flex min-h-[44px] items-center justify-between gap-3 border-b border-white/[0.06] py-2 text-[13.5px] text-[#dedee4] last:border-b-0 min-[641px]:[&:nth-last-child(2)]:border-b-0"
                >
                  <dt className="truncate">{desc}</dt>
                  <dd className="m-0 flex shrink-0 items-center gap-1.5">
                    {keys.map((key) => (
                      <kbd key={key}>{key}</kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </SettingSection>

          <SettingSection id="about" title={labels.about}>
            <AboutUpdateCard
              runtimeLabel={runtimeLabel}
              appVersion={appVersion}
              prefs={prefs}
              updater={updater}
            />

            {updater?.supported && (
              <>
                <SettingRow
                  title="自动检查更新"
                  description="启动应用后在后台静默检查新版本，不打断正常观看"
                  checked={prefs.autoCheckUpdates ?? true}
                  onChange={() => set({ ...prefs, autoCheckUpdates: !(prefs.autoCheckUpdates ?? true) })}
                />
                <SettingRow
                  title="自动下载新版本"
                  description="发现新版本后自动静默下载并校验签名，就绪后提示重启安装"
                  checked={prefs.autoDownloadUpdates ?? true}
                  onChange={() =>
                    set({ ...prefs, autoDownloadUpdates: !(prefs.autoDownloadUpdates ?? true) })
                  }
                />
              </>
            )}
          </SettingSection>
        </div>
      </div>
    </div>
  )
}
