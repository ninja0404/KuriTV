import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { AnimatePresence, useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { ChevronLeft, Database, LoaderCircle } from 'lucide-react'
import type { PlatformAdapter } from '@kuritv/core'
import { Empty, UiProviders } from './components'
import { appleSpring, instantTransition } from './lib/motion'
import { Home } from './discover'
import type { ChannelFilters } from './discover/types'
import { Personal } from './library/Personal'
import { useAppUpdater } from './library/useAppUpdater'
import { useDownloads } from './library/useDownloads'
import { useLibrary } from './library/useLibrary'
import { AppHeader, type ShellDialog } from './navigation/AppHeader'
import { LinkDialog } from './navigation/LinkDialog'
import { lazyPage } from './navigation/lazyPage'
import { useFullscreen } from './navigation/useFullscreen'
import { useNavigation } from './navigation/useNavigation'
import { NodeAccess } from './node/NodeAccess'
import { useNodeSession } from './node/useNodeSession'
import { usePlayback } from './player/usePlayback'
import { RuntimeContext, isMac, useRuntime } from './runtime'
import { createAppQueryClient, useStorageStore } from './storage'
import { useNotifications, type Notify } from './useNotifications'
import './styles/style.css'

const Player = lazy(() => import('./player/Player').then((m) => ({ default: m.Player })))
const UpdateDialog = lazy(() =>
  import('./library/UpdateDialog').then((m) => ({ default: m.UpdateDialog })),
)
const Discover = lazyPage('discover', () => import('./discover/Discover').then((m) => m.Discover))
const Settings = lazyPage('settings', () => import('./library/Settings').then((m) => m.Settings))
const Sources = lazyPage('sources', () => import('./library/Sources').then((m) => m.Sources))
const Downloads = lazyPage('downloads', () => import('./library/Downloads').then((m) => m.Downloads))

export function AppShell({ platform, endpoint }: { platform: PlatformAdapter; endpoint: string }) {
  const [queryClient] = useState(createAppQueryClient)
  return (
    <QueryClientProvider client={queryClient}>
      <UiProviders>
        <ShellContent platform={platform} endpoint={endpoint} />
      </UiProviders>
    </QueryClientProvider>
  )
}

function ShellContent({ platform, endpoint }: { platform: PlatformAdapter; endpoint: string }) {
  const reducedMotion = useReducedMotion()
  const { notify, offline, message, runAction } = useNotifications()
  const session = useNodeSession(platform, endpoint, notify)
  const storage = useStorageStore((state) => state.status)
  const hydrate = useStorageStore((state) => state.hydrate)
  useEffect(() => {
    void hydrate()
  }, [hydrate])
  if (storage === 'loading')
    return (
      <div className="grid h-full place-items-center text-muted" role="status" aria-label="正在载入本地数据">
        <LoaderCircle className="motion-safe:animate-spin" aria-hidden />
      </div>
    )
  if (storage === 'error')
    return (
      <Empty icon={Database}>
        <span role="alert">无法读取本地数据，请检查存储权限后重试。</span>
        <button className="secondary" onClick={() => void hydrate()}>
          重试
        </button>
      </Empty>
    )
  return (
    <RuntimeContext.Provider value={session.client}>
      {session.locked ? (
        <NodeAccess
          key={session.address}
          address={session.address}
          name={session.status?.info?.name}
          login={session.login}
          reset={platform.node?.getAddress() ? () => session.switchNode('') : undefined}
        />
      ) : (
        <Workspace key={session.address} session={session} notify={notify} offline={offline} />
      )}
      <AnimatePresence>
        {message && (
          <motion.div
            key="toast"
            className="toast"
            role="status"
            initial={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, x: '-50%', y: 12, scale: 0.94 }}
            animate={{ opacity: 1, x: '-50%', y: 0, scale: 1 }}
            exit={reducedMotion ? { opacity: 0, x: '-50%' } : { opacity: 0, x: '-50%', y: 8, scale: 0.96 }}
            transition={reducedMotion ? instantTransition : appleSpring.toast}
          >
            {message.text}
            {message.action && <button onClick={runAction}>{message.action.label}</button>}
          </motion.div>
        )}
      </AnimatePresence>
    </RuntimeContext.Provider>
  )
}

function BackButton({ destination, onBack }: { destination: string; onBack: () => void }) {
  return (
    <button className="back-button" onClick={onBack} aria-label={'返回' + destination}>
      <ChevronLeft size={17} aria-hidden />
      返回{destination}
    </button>
  )
}

function Workspace({
  session,
  notify,
  offline,
}: {
  session: ReturnType<typeof useNodeSession>
  notify: Notify
  offline: boolean
}) {
  const { platform } = useRuntime()
  const fullscreen = useFullscreen(notify)
  const [dialog, setDialog] = useState<ShellDialog>(null)
  const dismiss = () => setDialog(null)
  const search = useRef<HTMLInputElement>(null)
  const library = useLibrary(notify)
  const {
    prefs,
    setPrefs,
    history,
    active,
    sources,
    healthByUrl,
    batchProgress,
    singleCheckingUrls,
    addSource,
    updateSource,
    toggleSource,
    setSourcesEnabled,
    removeSource,
    restoreMissingDefaults,
    resetDefaultSources,
    checkSources,
    checkSingleSource,
    stopBatchCheck,
    exportData,
    importData,
  } = library
  const { playing, setPictureInPicture, actions: playback, choose, closePlayer } = usePlayback(
    library,
    dismiss,
    notify,
  )
  const playerVisible = !!playing && !playing.pictureInPicture
  const navigation = useNavigation({ active, playing: playerVisible, dismiss, closePlayer })
  const {
    channel,
    searchSession,
    panels,
    page,
    previous,
    query,
    content,
    searchContent,
    overlay,
    scrollByPage,
    navigate,
    back,
  } = navigation
  const [filters, setFilters] = useState<Record<string, ChannelFilters>>({})
  const { downloads, busy, prepare, downloadLimit, ...manager } = useDownloads(page, notify)
  const updater = useAppUpdater({ prefs, setPrefs, playing: !!playing, offline, notify })
  const [downloadGroupKey, setDownloadGroupKey] = useState<string | null>(null)
  useEffect(() => {
    if (page !== '下载管理') setDownloadGroupKey(null)
  }, [page])
  const inDownloadDetail = page === '下载管理' && downloadGroupKey !== null
  function handleBack() {
    if (inDownloadDetail) {
      setDownloadGroupKey(null)
      return
    }
    back()
  }
  const actions = useMemo(
    () => ({ ...playback, download: platform.downloads ? prepare : undefined }),
    [playback, platform.downloads, prepare],
  )
  const props = { actions, navigate, sources: searchSession?.channelSources ?? active }
  const personal = ['我的收藏', '观看历史'].includes(page)
  const pages: Record<string, ReactNode> = {
    设置: (
      <Settings
        prefs={prefs}
        set={setPrefs}
        downloadLimit={downloadLimit}
        updater={updater}
        navigate={navigate}
        nodeStatus={session.status}
        onSwitchNode={platform.node ? session.switchNode : undefined}
        onLogoutNode={platform.node ? session.logout : undefined}
        onExportData={exportData}
        onImportData={(file) => void importData(file)}
        notify={notify}
      />
    ),
    片源管理: (
      <Sources
        sources={sources}
        healthByUrl={healthByUrl}
        batchProgress={batchProgress}
        singleCheckingUrls={singleCheckingUrls}
        onAdd={addSource}
        onUpdate={updateSource}
        onToggle={toggleSource}
        onSetSourcesEnabled={setSourcesEnabled}
        onRemove={removeSource}
        onRestoreMissing={restoreMissingDefaults}
        onResetDefaults={resetDefaultSources}
        onCheckSources={(targets) => void checkSources(targets)}
        onCheckSource={(target) => void checkSingleSource(target)}
        onStopBatchCheck={stopBatchCheck}
        notify={notify}
      />
    ),
    下载管理: (
      <Downloads
        {...manager}
        selectedGroupKey={downloadGroupKey}
        onSelectGroup={setDownloadGroupKey}
        act={downloads}
        browse={() => navigate('精选')}
        play={(f, entry) => actions.watch([f], entry)}
        notify={notify}
      />
    ),
  }

  return (
    <>
      <div
        className={'app ' + (platform.id === 'desktop' && isMac && !fullscreen ? 'mac' : '')}
        aria-hidden={playerVisible}
        inert={playerVisible}
      >
        <AppHeader
          navigation={{ ...navigation, back: handleBack }}
          library={library}
          actions={actions}
          dialog={dialog}
          setDialog={setDialog}
          fullscreen={fullscreen}
          playing={playerVisible}
          busy={busy}
          hasUpdate={updater.hasBadge}
          choose={choose}
          search={search}
        />
        {offline && (
          <div className="offline" role="status">
            网络已断开{' '}
            {platform.downloads && (
              <button onClick={() => navigate('下载管理')}>查看离线视频</button>
            )}
          </div>
        )}
        {searchSession && (
          <div
            key={searchSession.version}
            ref={searchContent}
            className="scroll overlay-page"
            inert={!!panels.length}
            aria-hidden={!!panels.length}
          >
            <main>
              <div className="back">
                <BackButton destination="频道" onBack={back} />
              </div>
              <Discover {...props} sources={searchSession.sources} page="搜索" query={query}>
                <div className="section-head !mb-4">
                  <div className="result-title min-w-0">
                    <h1 className="truncate">“{query}”</h1>
                  </div>
                </div>
              </Discover>
            </main>
          </div>
        )}
        <div
          className="scroll"
          ref={content}
          inert={!!panels.length || !!searchSession}
          aria-hidden={!!panels.length || !!searchSession}
        >
          <main>
            {channel === '精选' ? (
              <Home
                {...props}
                history={history}
                covered={!!(playerVisible || panels.length || searchSession || dialog || updater.dialogOpen)}
              />
            ) : (
              <Discover
                {...props}
                key={channel}
                filters={filters[channel]}
                onFilter={(next) => setFilters((prev) => ({ ...prev, [channel]: next }))}
                page={channel}
                query=""
                onSearch={() => search.current?.focus()}
              />
            )}
          </main>
        </div>
        {!!panels.length && (
          <div
            key={page}
            className="scroll overlay-page"
            ref={overlay}
            onScroll={(e) => scrollByPage.current.set(page, e.currentTarget.scrollTop)}
          >
            <main>
              <div className="back">
                <BackButton destination={inDownloadDetail ? '下载管理' : previous} onBack={handleBack} />
              </div>

              {personal ? (
                <Personal
                  page={page}
                  library={library}
                  actions={actions}
                  navigate={navigate}
                  confirm={dialog === 'clear'}
                  setConfirm={(on) => setDialog(on ? 'clear' : null)}
                />
              ) : (
                pages[page]
              )}
            </main>
          </div>
        )}
      </div>
      {dialog && typeof dialog === 'object' && (
        <LinkDialog address={dialog.address} close={dismiss} watch={actions.watch} />
      )}
      {updater.dialogOpen && updater.state && (
        <Suspense fallback={null}>
          <UpdateDialog
            state={updater.state}
            busyDownloads={busy}
            installing={updater.installing}
            onClose={updater.closeDialog}
            onDownload={() => void updater.startDownload()}
            onInstall={() => void updater.installAndRelaunch()}
            onRetryCheck={() => void updater.checkManually()}
            onSkip={updater.skipVersion}
            onOpenReleases={() => void updater.openReleases()}
          />
        </Suspense>
      )}
      {playing && (
        <Suspense fallback={<div className="player fixed inset-0 z-10 bg-black" />}>
          <Player
            key={playing.id}
            onPictureChange={setPictureInPicture}
            fullscreen={fullscreen}
            playing={playing}
            sources={active}
            actions={actions}
            close={closePlayer}
            save={(entry) => library.save(entry, playing.group)}
            toggleAutoNext={() => setPrefs({ ...prefs, autoNext: !prefs.autoNext })}
            prefs={prefs}
            download={(payload) => downloads({ action: 'add', ...payload })}
            notify={notify}
          />
        </Suspense>
      )}
    </>
  )
}
