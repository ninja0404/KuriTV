import { useCallback, useEffect, useRef, useState } from 'react'
import { readable, type Prefs, type UpdateSnapshot } from '@kuritv/core'
import { useRuntime } from '../runtime'
import type { Notify } from '../useNotifications'

const STARTUP_CHECK_DELAY_MS = 4_000
const PERIODIC_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000
const FOREGROUND_CHECK_COOLDOWN_MS = 6 * 60 * 60 * 1000

export type AppUpdaterController = {
  state: UpdateSnapshot | null
  supported: boolean
  hasBadge: boolean
  dialogOpen: boolean
  installing: boolean
  openDialog: () => void
  closeDialog: () => void
  checkManually: () => Promise<void>
  startDownload: () => Promise<void>
  installAndRelaunch: () => Promise<void>
  skipVersion: (version: string) => void
  openReleases: () => Promise<void>
}

export function useAppUpdater({
  prefs,
  setPrefs,
  playing,
  offline,
  notify,
}: {
  prefs: Prefs
  setPrefs: (next: Prefs) => void
  playing: boolean
  offline: boolean
  notify: Notify
}): AppUpdaterController {
  const { platform } = useRuntime()
  const updater = platform.updater
  const [state, setState] = useState<UpdateSnapshot | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)
  const [installing, setInstalling] = useState(false)

  const prefsRef = useRef(prefs)
  prefsRef.current = prefs
  const playingRef = useRef(playing)
  playingRef.current = playing
  const offlineRef = useRef(offline)
  offlineRef.current = offline
  const dialogOpenRef = useRef(dialogOpen)
  dialogOpenRef.current = dialogOpen

  const lastCheckedRef = useRef(0)
  const autoDownloadedRef = useRef<string | null>(null)
  const notifiedKeyRef = useRef<string | null>(null)
  const deferredNoticeRef = useRef<{ key: string; text: string } | null>(null)

  const autoCheckEnabled = prefs.autoCheckUpdates ?? true
  const autoDownloadEnabled = prefs.autoDownloadUpdates ?? true

  useEffect(() => {
    if (!updater) return
    let active = true
    let unlisten: (() => void) | undefined

    void updater
      .subscribe((next) => {
        if (!active) return
        if (next.checkedAt) lastCheckedRef.current = next.checkedAt
        setState(next)
      })
      .then((fn) => {
        if (!active) fn()
        else unlisten = fn
      })
      .catch(() => {})

    void updater
      .getState()
      .then((initial) => {
        if (!active) return
        if (initial.checkedAt) lastCheckedRef.current = initial.checkedAt
        setState(initial)
      })
      .catch(() => {})

    return () => {
      active = false
      unlisten?.()
    }
  }, [updater])

  const silentCheck = useCallback(async () => {
    if (!updater || offlineRef.current) return
    if (!(prefsRef.current.autoCheckUpdates ?? true)) return
    try {
      const next = await updater.check({ silent: true })
      lastCheckedRef.current = next.checkedAt ?? Date.now()
      setState(next)
    } catch {
      // Background update checks fail quietly to avoid interrupting playback or browsing.
    }
  }, [updater])

  useEffect(() => {
    if (!updater || !state?.configured || !autoCheckEnabled) return

    const startupTimer = window.setTimeout(() => {
      if (Date.now() - lastCheckedRef.current >= FOREGROUND_CHECK_COOLDOWN_MS) {
        void silentCheck()
      }
    }, STARTUP_CHECK_DELAY_MS)

    const periodicTimer = window.setInterval(() => {
      if (!playingRef.current) void silentCheck()
    }, PERIODIC_CHECK_INTERVAL_MS)

    const onVisibility = () => {
      if (document.visibilityState !== 'visible') return
      if (playingRef.current || offlineRef.current) return
      if (Date.now() - lastCheckedRef.current >= FOREGROUND_CHECK_COOLDOWN_MS) {
        void silentCheck()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    return () => {
      window.clearTimeout(startupTimer)
      window.clearInterval(periodicTimer)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [updater, state?.configured, autoCheckEnabled, silentCheck])

  useEffect(() => {
    if (!updater || !state || offline) return
    if (state.phase !== 'available' || !state.release) return
    if (!autoDownloadEnabled) return
    if (prefs.skippedUpdateVersion === state.release.version) return
    if (autoDownloadedRef.current === state.release.version) return

    autoDownloadedRef.current = state.release.version
    void updater
      .download()
      .then((next) => setState(next))
      .catch(() => {})
  }, [updater, state, offline, autoDownloadEnabled, prefs.skippedUpdateVersion])

  useEffect(() => {
    if (!state?.release) return
    const version = state.release.version
    const skipped = prefs.skippedUpdateVersion === version
    if (skipped) return

    let key: string | null = null
    let text: string | null = null
    if (state.phase === 'ready') {
      key = `ready:${version}`
      text = `新版本 v${version} 已下载就绪，重启后生效`
    } else if (state.phase === 'available' && !autoDownloadEnabled) {
      key = `available:${version}`
      text = `发现新版本 v${version}`
    }
    if (!key || !text || notifiedKeyRef.current === key) return

    if (playing || dialogOpenRef.current) {
      if (playing) deferredNoticeRef.current = { key, text }
      return
    }
    notifiedKeyRef.current = key
    deferredNoticeRef.current = null
    notify(text, { label: '查看更新', onClick: () => setDialogOpen(true) })
  }, [state, prefs.skippedUpdateVersion, autoDownloadEnabled, playing, notify])

  useEffect(() => {
    if (playing || dialogOpen) return
    const deferred = deferredNoticeRef.current
    if (!deferred || notifiedKeyRef.current === deferred.key) return
    notifiedKeyRef.current = deferred.key
    deferredNoticeRef.current = null
    notify(deferred.text, { label: '查看更新', onClick: () => setDialogOpen(true) })
  }, [playing, dialogOpen, notify])

  const checkManually = useCallback(async () => {
    if (!updater) return
    if (state?.phase === 'checking' || state?.phase === 'downloading') return
    try {
      const next = await updater.check({ silent: false })
      lastCheckedRef.current = next.checkedAt ?? Date.now()
      setState(next)
      if ((next.phase === 'available' || next.phase === 'ready') && next.release) {
        if (prefsRef.current.skippedUpdateVersion === next.release.version) {
          setPrefs({ ...prefsRef.current, skippedUpdateVersion: undefined })
        }
        setDialogOpen(true)
      } else if (next.phase === 'up-to-date') {
        notify('当前已是最新版本')
      } else if (next.phase === 'error' && next.error) {
        notify(next.error)
      }
    } catch (error) {
      notify(readable(error))
    }
  }, [updater, state?.phase, setPrefs, notify])

  const startDownload = useCallback(async () => {
    if (!updater) return
    if (state?.phase === 'downloading') return
    if (state?.release && prefsRef.current.skippedUpdateVersion === state.release.version) {
      setPrefs({ ...prefsRef.current, skippedUpdateVersion: undefined })
    }
    try {
      const next = await updater.download()
      setState(next)
      if (next.phase === 'error' && next.error && !dialogOpenRef.current) {
        notify(next.error)
      }
    } catch (error) {
      notify(readable(error))
    }
  }, [updater, state?.phase, state?.release, setPrefs, notify])

  const installAndRelaunch = useCallback(async () => {
    if (!updater || installing) return
    setInstalling(true)
    try {
      await updater.installAndRelaunch()
    } catch (error) {
      setInstalling(false)
      notify(readable(error))
    }
  }, [updater, installing, notify])

  const skipVersion = useCallback(
    (version: string) => {
      setPrefs({ ...prefsRef.current, skippedUpdateVersion: version })
      setDialogOpen(false)
      notify(`已跳过 v${version}，可在「设置 → 关于 KuriTV」随时检查更新`)
    },
    [setPrefs, notify],
  )

  const openReleases = useCallback(async () => {
    if (!updater) return
    try {
      await updater.openReleasePage()
    } catch (error) {
      notify(readable(error))
    }
  }, [updater, notify])

  const hasBadge = Boolean(
    updater &&
      state?.release &&
      (state.phase === 'ready' ||
        state.phase === 'downloading' ||
        (state.phase === 'available' && prefs.skippedUpdateVersion !== state.release.version)),
  )

  return {
    state,
    supported: Boolean(updater),
    hasBadge,
    dialogOpen,
    installing,
    openDialog: () => setDialogOpen(true),
    closeDialog: () => setDialogOpen(false),
    checkManually,
    startDownload,
    installAndRelaunch,
    skipVersion,
    openReleases,
  }
}
