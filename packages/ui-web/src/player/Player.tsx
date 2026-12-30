import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import * as motion from 'motion/react-m'
import {
  Camera,
  ChevronLeft,
  ChevronRight,
  Download,
  Heart,
  ListVideo,
  LoaderCircle,
  Maximize,
  Minimize,
  Pause,
  PictureInPicture2,
  Pin,
  Play,
  Repeat,
  RotateCcw,
  RotateCw,
  Settings2,
  SkipForward,
  X,
} from 'lucide-react'
import type { MediaSpan, PlaybackSession, PlaybackEventHandlers, SlotId } from '@kuritv/player-web'
import { FloatingPlayer } from './FloatingPlayer'
import { usePlayerWindow } from './usePlayerWindow'
import { SubtitleButton, SubtitleOptions, SubtitleTrack, useAssRenderer, useSubtitles } from './Subtitles'
import { Timeline, VolumeControl, VolumeHud, useScrub } from './PlaybackSliders'
import { SpeedControl } from './SpeedControl'
import { usePlayerShortcuts } from './usePlayerShortcuts'
import { TrackOptions, useTracks } from './TrackOptions'
import { isMeaningfulTrack, QualityPanel } from './QualityPanel'
import { cn } from '../lib/cn'
import { kuriEase } from '../lib/motion'
import { isMac, useRuntime } from '../runtime'
import { useStored } from '../useStored'
import { CastButton } from './Cast'
import { usePlaybackPlan } from './usePlaybackPlan'
import { useCompatibility } from './useCompatibility'
import {
  clock,
  downloadTarget,
  formatQualityLabel,
  formatQualityShort,
  formatRouteDisplayList,
  groupQualityTiers,
  hasFixedQualityLinesKind,
  isLiveSourceKind,
  isPlaylist,
  parseLocalMedia,
  parseQualityHeight,
  playbackPosition,
  qualityTier,
  readable,
  resumeTime,
  speeds,
  supportsRouteSwitchingKind,
  type DownloadPayload,
  type Entry,
  type Film,
  type Prefs,
  type Source,
} from '@kuritv/core'
import { Icon, Choices, Switch } from '../components'
import { Artwork, EpisodeList, type Browse } from '../films'
import { useSeamlessSwap } from './useSeamlessSwap'
import { SwapPill, WAVE_MASK_IMAGE, WaveSheen } from './WaveTransition'

export type Playing = {
  id: number
  group: Film[]
  entry?: Entry
  presentation: 'inline' | 'pip' | 'pip-browsing'
}
type Props = {
  fullscreen: boolean
  playing: Playing
  onPictureChange: (active: boolean, stopped?: boolean) => void
  sources: Source[]
  actions: Browse
  close: () => void
  save: (e: Entry) => void
  prefs: Prefs
  toggleAutoNext: () => void
  download: (payload: DownloadPayload) => void
  notify: (s: string) => void
}
const modes = ['适应', '填充', '拉伸'] as const
const formatItems = modes.map((m, i) => [i, m] as const)
const fits = ['contain', 'cover', 'fill'] as const
const slots: readonly SlotId[] = [0, 1]
const supportsHlsBuffer =
  typeof MediaSource !== 'undefined' && MediaSource.isTypeSupported('video/mp4; codecs="avc1.42E01E"')
const audioOnlyPattern = /\.(?:mp3|aac|m4a|ogg|opus|flac|wav)(?:[?#]|$)/i

function resolveSegmentedMode({
  targetUrl,
  targetIsHls,
  live,
  speed,
  compatibility,
  compatibilityAddress,
  forceSegmented,
}: {
  targetUrl: string
  targetIsHls: boolean
  live: boolean
  speed: number
  compatibility?: boolean
  compatibilityAddress?: string
  forceSegmented?: boolean
}) {
  const hlsBuffered =
    targetIsHls &&
    (compatibility ? supportsHlsBuffer : !live && supportsHlsBuffer && /^https?:/i.test(targetUrl))
  const localMp4 = compatibility
    ? Boolean(compatibilityAddress) && !targetIsHls
    : parseLocalMedia(targetUrl)?.mp4
  const supportsSegments =
    isMac && !live && (targetIsHls || localMp4 || /\.(?:mp4|m4v)(?:[?#]|$)/i.test(targetUrl))
  return {
    supportsSegments,
    segmented: hlsBuffered || (supportsSegments && (speed > 2 || Boolean(forceSegmented))),
  }
}

export function Player({
  fullscreen,
  playing: { group, entry, presentation },
  onPictureChange,
  sources,
  actions,
  close,
  save,
  prefs,
  toggleAutoNext,
  download,
  notify,
}: Props) {
  const { platform, media, streamVariant } = useRuntime()
  const pictureInPicture = presentation !== 'inline'
  const browsing = presentation === 'pip-browsing'
  const plan = usePlaybackPlan(group, entry, sources)
  const { episodes, index, current, route, url } = plan
  const film = route?.film ?? group[0]
  const [attempt, setAttempt] = useState(0)
  const [castOpen, setCastOpen] = useState(false)
  const [panel, setPanel] = useState<'episodes' | 'options' | 'speed' | 'lines' | 'quality' | null>(null)
  const [linesOrigin, setLinesOrigin] = useState<'quality' | 'options' | null>(null)
  const [paused, setPaused] = useState(true)
  const [phase, setPhase] = useState<'starting' | 'buffering' | 'ready'>('starting')
  const busy = phase !== 'ready'
  const [fault, setFault] = useState('')
  const [slow, setSlow] = useState(false)
  const [controlsHovered, setControlsHovered] = useState(false)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [cached, setCached] = useState<MediaSpan[]>([])
  const [buffer, setBuffer] = useState<TimeRanges>()
  const [measuredHeight, setMeasuredHeight] = useState(0)
  const [measuredWidth, setMeasuredWidth] = useState(0)
  const [videoMetaReady, setVideoMetaReady] = useState(false)
  const [speed, setRate] = useState(prefs.speed)
  const [fastSource, setFastSource] = useState<string>()
  const speedTrigger = useRef<HTMLButtonElement>(null)
  const [sound, setSound] = useStored('sound', { level: prefs.volume || 0.78, muted: prefs.volume === 0 })
  const vol = sound.muted ? 0 : sound.level
  const [mode, setMode] = useState(0)
  const [visibility, setVisibility] = useState<'visible' | 'idle' | 'hidden'>('visible')
  const [loop, setLoop] = useState<number[]>([])
  const [repeat, setRepeat] = useState(false)
  const subtitles = useSubtitles(notify)
  const [captionText, setCaptionText] = useState('')
  const player = useRef<HTMLDivElement>(null)
  const video = useRef<HTMLVideoElement>(null)
  const scrub = useScrub(video, seekTo, play)
  const session = useRef<PlaybackSession | null>(null)
  const pendingTrackSwitch = useRef<{ target: number; previous: number; label: string } | null>(null)
  const tracks = useTracks(session, (level) => {
    const pending = pendingTrackSwitch.current
    if (!pending || pending.target !== level) return
    pendingTrackSwitch.current = null
    swap.triggerWave('sheen', swap.currentSlot(), pending.label)
  })
  const start = useRef(plan.resumed ? resumeTime(entry) : 0)
  const resumeSynced = useRef(episodes.length > 0)
  if (!resumeSynced.current && episodes.length > 0) {
    resumeSynced.current = true
    start.current = plan.resumed ? resumeTime(entry) : 0
  }
  const saved = useRef(0)
  const keepPaused = useRef(false)
  const speedRef = useRef(speed)
  speedRef.current = speed
  const volRef = useRef(vol)
  volRef.current = vol
  const repeatRef = useRef(repeat)
  repeatRef.current = repeat
  const idleTimer = useRef<number>(0)
  const clickTimer = useRef<number>(0)
  const touchInput = useRef(false)
  const pendingTap = useRef(0)
  const skipTimer = useRef(0)
  const [jump, setJump] = useState<{ from: number; to: number }>()
  const volumeHudTimer = useRef(0)
  const [volumeHud, setVolumeHud] = useState(false)
  const live = isLiveSourceKind(film.source.kind)
  const recoverPlayback = useEffectEvent(() => plan.recover())
  const computeSegmentedForUrl = (targetUrl: string, targetIsHls: boolean, targetSpeed: number) =>
    resolveSegmentedMode({
      targetUrl,
      targetIsHls,
      live,
      speed: targetSpeed,
    }).segmented
  const swap = useSeamlessSwap({
    live,
    currentUrl: url,
    media,
    computeSegmented: computeSegmentedForUrl,
    resolveChoice: plan.resolveChoice,
    commitChoice: plan.commitChoice,
    videoRef: video,
    sessionRef: session,
    keepPausedRef: keepPaused,
    speedRef,
    volRef,
    repeatRef,
    buildActiveEvents,
    onPromoted: ({ video: promotedVideo, resolved, segmented: targetSegmented, tracks: promotedTracks }) => {
      pendingTrackSwitch.current = null
      saved.current = 0
      start.current = 0
      setFastSource(targetSegmented ? resolved.url : undefined)
      setFault('')
      setSlow(false)
      setPhase('ready')
      setPaused(promotedVideo.paused)
      setTime(Number.isFinite(promotedVideo.currentTime) ? promotedVideo.currentTime : 0)
      setDuration(Number.isFinite(promotedVideo.duration) ? promotedVideo.duration : 0)
      setBuffer(promotedVideo.buffered)
      setMeasuredHeight(promotedVideo.videoHeight > 0 ? promotedVideo.videoHeight : 0)
      setMeasuredWidth(promotedVideo.videoWidth > 0 ? promotedVideo.videoWidth : 0)
      setVideoMetaReady(promotedVideo.readyState >= 1)
      tracks.hydrate(promotedTracks)
      wake()
    },
  })
  const videoKey = (slot: SlotId, generation: number) => `${slot}:${attempt}:${generation}`
  const activeVideoKey = videoKey(swap.activeSlot, swap.activeGeneration)
  const { popup, endFloating, pinned, full, picture, screenshot, togglePin } = usePlayerWindow(
    player,
    video,
    fullscreen,
    notify,
    activeVideoKey,
    onPictureChange,
    browsing,
  )
  useAssRenderer(video, subtitles, activeVideoKey, notify)
  const hasLines = Boolean(
    current && current.routes.length > 1 && supportsRouteSwitchingKind(film.source.kind),
  )
  const hasSelection = episodes.length > 1 || (episodes.length > 0 && index < 0)
  const panelTitle =
    panel === 'options'
      ? '播放设置'
      : panel === 'lines'
        ? '切换片源'
        : panel === 'quality'
          ? '清晰度'
          : '选集'
  const fixedQuality = Boolean(
    current && current.routes.length > 1 && hasFixedQualityLinesKind(film.source.kind),
  )
  const planQualityTiers = useMemo(() => groupQualityTiers(plan.heights), [plan.heights])
  const meaningfulTracks = useMemo(() => tracks.levels.filter(isMeaningfulTrack), [tracks.levels])
  const isLiveAudioOnly =
    live &&
    (audioOnlyPattern.test(url ?? '') ||
      (videoMetaReady &&
        measuredWidth === 0 &&
        measuredHeight === 0 &&
        !planQualityTiers.length &&
        !meaningfulTracks.length))
  const showQuality = Boolean((url || current?.routes.length) && !isLiveAudioOnly)
  const qualityExpanded =
    panel === 'quality' || (panel === 'lines' && linesOrigin !== 'options' && showQuality)
  const optionsExpanded =
    panel === 'options' || (panel === 'lines' && (linesOrigin === 'options' || !showQuality))
  const fixedLine = fixedQuality && route ? route.film.lines[route.line]?.name : undefined
  const track = tracks.levels[tracks.quality] ?? (tracks.levels.length === 1 ? tracks.levels[0] : undefined)
  const trackHeight = parseQualityHeight(track ?? '')
  const activeHeight = fixedQuality
    ? (route?.height ?? parseQualityHeight(fixedLine ?? ''))
    : plan.choice.height ||
      (tracks.quality >= 0 && trackHeight) ||
      measuredHeight ||
      plan.activeRouteHeight ||
      trackHeight
  const activeLabel = activeHeight
    ? formatQualityShort(activeHeight)
    : fixedLine || (isMeaningfulTrack(track) ? track : '')
  const qualityButtonLabel =
    activeLabel || (planQualityTiers.length > 1 || meaningfulTracks.length > 1 ? '自动' : '清晰度')
  const displayRoutes = useMemo(
    () =>
      formatRouteDisplayList(
        (current?.routes ?? []).map((r) => ({
          sourceName: r.film.source.name,
          lineName: r.film.lines[r.line]?.name,
          height: r === route ? activeHeight : plan.routeHeights.get(r.url),
        })),
      ),
    [current, route, activeHeight, plan.routeHeights],
  )
  const name = film.title + (episodes.length > 1 && current ? ' · ' + current.name : '')
  const compatibility = useCompatibility(url)
  useEffect(() => setCastOpen(false), [url])
  const address = compatibility.enabled ? compatibility.address : url && media(url)
  const isHls = isPlaylist(compatibility.address || url || '')
  const { supportsSegments, segmented } = url
    ? resolveSegmentedMode({
        targetUrl: url,
        targetIsHls: isHls,
        live,
        speed,
        compatibility: compatibility.enabled,
        compatibilityAddress: compatibility.address,
        forceSegmented: fastSource === url,
      })
    : { supportsSegments: false, segmented: false }
  const fastMp4 = segmented && !isHls
  const liked = actions.liked(film)
  const { drag } = scrub
  const shownTime = drag ?? time
  const loadingIssue =
    plan.error ||
    fault ||
    (slow && busy
      ? compatibility.enabled
        ? '兼容处理耗时较长，可继续等待或返回'
        : '片源响应较慢，可继续等待或重新加载'
      : '')
  const panelRef = useRef<HTMLElement>(null)
  const panelButton = useRef<HTMLButtonElement | null>(null)
  useLayoutEffect(() => {
    const host = player.current
    const box = panelRef.current
    if (!host || !box) return
    const trigger = host.querySelector<HTMLButtonElement>('.toolbar .icon[aria-expanded="true"]')
    if (!trigger) return
    panelButton.current = trigger
    const bar = trigger.closest<HTMLElement>('.toolbar')!
    const place = () => {
      const bounds = trigger.getBoundingClientRect()
      const rect = host.getBoundingClientRect()
      const x = (bounds.left + bounds.right) / 2 - rect.left
      const left = Math.max(14, Math.min(host.clientWidth - box.offsetWidth - 14, x - box.offsetWidth / 2))
      box.style.left = left + 'px'
      const bottom = rect.bottom - bar.getBoundingClientRect().top + 42
      box.style.bottom = bottom + 'px'
      box.style.maxHeight = Math.max(0, host.clientHeight - bottom - 16) + 'px'
      box.style.setProperty('--origin', x - left + 'px')
      host.style.setProperty('--caption-right', host.clientWidth - left + 16 + 'px')
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(host)
    observer.observe(box)
    observer.observe(trigger)
    observer.observe(bar)
    const qualityMenu = panel === 'quality' || panel === 'lines'
    if (!box.contains(document.activeElement) && (qualityMenu || trigger.matches(':focus-visible'))) {
      const chosen =
        box.querySelector<HTMLElement>('.episodes button[aria-pressed=true]') ??
        box.querySelector<HTMLElement>('[aria-pressed=true]') ??
        box.querySelector<HTMLElement>('.episodes button,.quality-option,.pills button')
      chosen?.focus({ preventScroll: true })
      if (qualityMenu) chosen?.scrollIntoView({ block: 'nearest' })
    }
    return () => observer.disconnect()
  }, [
    panel,
    linesOrigin,
    hasSelection,
    showQuality,
    hasLines,
    fullscreen,
    duration > 0,
    measuredHeight,
    plan.heights.length,
    tracks.levels.length,
  ])
  function dismissPanel(keyboard = false) {
    if (keyboard) (panel === 'speed' ? speedTrigger : panelButton).current?.focus({ preventScroll: true })
    setLinesOrigin(null)
    setPanel(null)
  }
  function returnToPanel(keyboard: boolean) {
    setPanel(linesOrigin)
    setLinesOrigin(null)
    if (keyboard) requestAnimationFrame(() => panelRef.current?.querySelector<HTMLButtonElement>('.quality-source-entry')?.focus())
  }
  function openLines(origin: 'quality' | 'options' | null) {
    setLinesOrigin(origin)
    setPanel('lines')
  }
  useEffect(() => {
    if (!busy || fault) return
    const timer = window.setTimeout(() => setSlow(true), 15000)
    return () => {
      window.clearTimeout(timer)
      setSlow(false)
    }
  }, [busy, fault, attempt, url])

  function buildActiveEvents(slot: SlotId): PlaybackEventHandlers {
    return {
      shouldPlay: () => !keepPaused.current,
      onBusy: (value) => {
        if (swap.currentSlot() !== slot) return
        if (value) {
          setPhase((previous) => (previous === 'starting' ? 'starting' : 'buffering'))
          return
        }
        if (video.current && video.current.readyState >= 2) start.current = 0
        setPhase('ready')
      },
      onCached: setCached,
      onCacheUnavailable: () => notify('本地缓存不可用，回看时可能需要重新加载'),
      ...tracks.events,
      onRetry: (reason) => {
        if (swap.currentSlot() === slot) notify(reason + '，正在重试当前分段')
      },
      onError: (message, at) => {
        if (swap.currentSlot() !== slot) return
        swap.cancelSwap(true)
        pendingTrackSwitch.current = null
        if (recoverPlayback()) {
          start.current = at ?? position()
          setAttempt((n) => n + 1)
          return
        }
        if (at !== undefined) {
          start.current = at
          setTime(at)
        }
        setPaused(true)
        setFault((previous) => previous || message)
      },
    }
  }

  useEffect(() => {
    swap.synchronize(
      url && address
        ? {
            address,
            sourceUrl: compatibility.enabled ? compatibility.address : url,
            position: start.current,
            hls: isHls,
            segmented,
            compatibility: compatibility.enabled,
            live,
            local: url.startsWith('local:') || url.startsWith('blob:'),
          }
        : undefined,
      attempt,
      () => {
        pendingTrackSwitch.current = null
        const v = video.current
        setPaused(true)
        setPhase('starting')
        setFault('')
        setSlow(false)
        setTime(0)
        setDuration(0)
        setCached([])
        setBuffer(undefined)
        setMeasuredHeight(0)
        setMeasuredWidth(0)
        setVideoMetaReady(false)
        scrub.reset()
        setJump(undefined)
        pendingTap.current = 0
        tracks.reset()
        if (!v) return
        if (!url) {
          if (plan.error) {
            setPhase('ready')
            if (index < 0 && episodes.length) setPanel('episodes')
          }
          return
        }
        if (!address) {
          if (compatibility.error) {
            setFault(compatibility.error)
            setPhase('ready')
          }
          return
        }
        saved.current = 0
      },
    )
    return () => clearTimeout(clickTimer.current)
  }, [url, address, compatibility.error, compatibility.enabled, attempt, plan.error, isHls, segmented, live])

  useEffect(() => {
    const v = video.current
    if (!v) return
    const syncDimensions = () => {
      if (v.videoHeight > 0) setMeasuredHeight(v.videoHeight)
      if (v.videoWidth > 0) setMeasuredWidth(v.videoWidth)
      if (v.readyState >= 1) setVideoMetaReady(true)
    }
    const syncMetadata = () => {
      syncDimensions()
      v.playbackRate = speedRef.current
      v.volume = volRef.current
      v.muted = volRef.current === 0
    }
    syncDimensions()
    v.addEventListener('loadedmetadata', syncMetadata)
    v.addEventListener('resize', syncDimensions)
    return () => {
      v.removeEventListener('loadedmetadata', syncMetadata)
      v.removeEventListener('resize', syncDimensions)
    }
  }, [url, attempt, swap.activeSlot])

  useEffect(() => {
    const v = video.current
    if (!v) return
    v.defaultPlaybackRate = speed
    v.playbackRate = speed
  }, [speed, url, attempt, swap.activeSlot])
  useLayoutEffect(() => {
    const v = video.current
    if (!v) return
    v.volume = vol
    v.muted = vol === 0
  }, [vol, url, attempt, swap.activeSlot])
  useEffect(
    () => () => {
      clearTimeout(idleTimer.current)
      clearTimeout(skipTimer.current)
      clearTimeout(clickTimer.current)
      clearTimeout(volumeHudTimer.current)
    },
    [],
  )

  function record(force = false, ended = false) {
    const v = video.current
    if (
      !v ||
      !url ||
      !route ||
      live ||
      !prefs.remember ||
      v.readyState < 1 ||
      !v.currentTime ||
      !Number.isFinite(v.duration)
    )
      return
    if (saved.current === v.currentTime || (!force && Math.abs(saved.current - v.currentTime) < 4)) return
    saved.current = v.currentTime
    save({
      film,
      line: route.line,
      ep: route.ep,
      time: ended ? v.duration : v.currentTime,
      duration: Number.isFinite(v.duration) ? v.duration : 0,
    })
  }
  function position() {
    return playbackPosition(video.current?.currentTime ?? 0, time, start.current, live)
  }
  function setSpeed(next: number) {
    if (supportsSegments && ((!segmented && next > 2) || (segmented && next <= 2 && fault))) {
      swap.resetAll()
      pendingTrackSwitch.current = null
      record(true)
      start.current = position()
      setAttempt((n) => n + 1)
    }
    setFastSource(supportsSegments && (next > 2 || (segmented && !fault)) ? url : undefined)
    setRate(next)
  }
  function changePlaybackMode() {
    swap.resetAll()
    pendingTrackSwitch.current = null
    record(true)
    start.current = position()
    setFastSource(undefined)
    setPanel(null)
    compatibility.toggle()
    setAttempt((n) => n + 1)
  }
  function retry() {
    swap.resetAll()
    pendingTrackSwitch.current = null
    record(true)
    start.current = position()
    if (compatibility.error) compatibility.retry()
    if (speed <= 2 && fault) setFastSource(undefined)
    plan.retry()
    setAttempt((n) => n + 1)
  }
  function change(next: number) {
    dismissPanel()
    if (!episodes[next] || (index === next && !loadingIssue)) return
    swap.resetAll()
    pendingTrackSwitch.current = null
    record(true)
    start.current = 0
    keepPaused.current = false
    setLoop([])
    subtitles.clear()
    plan.change(next)
    setAttempt((n) => n + 1)
  }
  function cancelActiveSwitch() {
    if (pendingTrackSwitch.current) {
      const { previous } = pendingTrackSwitch.current
      pendingTrackSwitch.current = null
      tracks.selectQuality(previous)
      swap.showNotice(null)
      return
    }
    swap.cancelSwap(true)
  }
  function formatSwapTargetLabel(kind: 'lines' | 'quality', selection: number | undefined) {
    if (kind === 'quality') {
      return selection ? formatQualityLabel(selection) || formatQualityShort(selection) : '自动画质'
    }
    if (selection === undefined) return '自动片源'
    const routes = current?.routes ?? []
    const targetRoute = routes[selection]
    if (!targetRoute) return '所选片源'
    if (fixedQuality) {
      const rawName = targetRoute.film.lines[targetRoute.line]?.name ?? ''
      const h = targetRoute.height ?? parseQualityHeight(rawName)
      return h ? formatQualityLabel(h) : rawName || '所选画质'
    }
    const info = displayRoutes[selection]
    return info ? [info.sourceName, info.lineName].filter(Boolean).join(' · ') : targetRoute.film.source.name
  }
  function canUseSeamlessSwap() {
    const v = video.current
    return Boolean(
      url &&
        address &&
        !fault &&
        !plan.error &&
        !compatibility.enabled &&
        !compatibility.error &&
        v &&
        !busy &&
        v.readyState >= 2 &&
        !v.error &&
        !session.current?.failed,
    )
  }
  function chooseStream(kind: 'lines' | 'quality', value: number, keyboard: boolean) {
    dismissPanel(keyboard)
    const selection = value < 0 ? undefined : value
    const sameChoice =
      selection === (kind === 'lines' ? plan.choice.manual : plan.choice.height) ||
      (kind === 'quality' &&
        selection !== undefined &&
        plan.choice.height !== undefined &&
        qualityTier(selection) === qualityTier(plan.choice.height)) ||
      (fixedQuality && selection !== undefined && current?.routes[selection] === route)
    if (sameChoice) {
      if (swap.notice?.kind === 'preparing') cancelActiveSwitch()
      return
    }
    if (canUseSeamlessSwap()) {
      pendingTrackSwitch.current = null
      const label = formatSwapTargetLabel(kind, selection)
      const fallbackUnit: '画质' | '片源' = kind === 'quality' || fixedQuality ? '画质' : '片源'
      swap.startSwap({
        kind,
        value: selection,
        label,
        fallbackUnit,
        target: { kind, value: selection },
        formatSuccess:
          kind === 'quality' && selection === undefined
            ? (resolved) => {
                const h = plan.routeHeights.get(resolved.route.url) ?? resolved.route.height
                return h ? `自动 · ${formatQualityShort(h)}` : '自动画质'
              }
            : undefined,
      })
      return
    }
    swap.resetAll()
    pendingTrackSwitch.current = null
    record(true)
    start.current = position()
    if (kind === 'lines') plan.line(selection)
    else plan.quality(selection)
    setAttempt((n) => n + 1)
  }
  function chooseTrackLevel(levelIndex: number, keyboard: boolean) {
    dismissPanel(keyboard)
    if (levelIndex === tracks.quality) {
      if (pendingTrackSwitch.current) cancelActiveSwitch()
      return
    }
    swap.cancelSwap(false)
    const raw = levelIndex >= 0 ? (tracks.levels[levelIndex] ?? '') : ''
    const parsedHeight = raw ? parseQualityHeight(raw) : undefined
    const label = levelIndex < 0 ? '自动画质' : parsedHeight ? formatQualityLabel(parsedHeight) : raw || '清晰度'
    const previous = tracks.quality
    tracks.selectQuality(levelIndex)
    if (!canUseSeamlessSwap()) {
      pendingTrackSwitch.current = null
      return
    }
    if (levelIndex < 0) {
      pendingTrackSwitch.current = null
      swap.triggerWave('sheen', swap.currentSlot(), '自动画质')
      return
    }
    if (tracks.activeLevel === levelIndex) {
      pendingTrackSwitch.current = null
      swap.showNotice({ kind: 'succeeded', label, id: Date.now() }, 1800)
      return
    }
    pendingTrackSwitch.current = { target: levelIndex, previous, label }
    swap.showNotice({ kind: 'preparing', label, target: { kind: 'track', value: levelIndex } })
  }
  function downloadCurrent() {
    if (!url) return
    const target = downloadTarget(film, group)
    const episodeName = episodes.length > 1 && current ? current.name : ''
    const levelHeight =
      tracks.quality >= 0 ? parseQualityHeight(tracks.levels[tracks.quality] ?? '') : undefined
    let targetUrl = url
    let height = plan.choice.height ?? route?.height ?? (measuredHeight || undefined)
    if (tracks.quality >= 0 && isHls) {
      const variant = levelHeight && streamVariant(url, levelHeight)
      if (!variant) return notify('当前画质无法单独下载')
      targetUrl = variant
      height = levelHeight
    } else if (levelHeight) {
      height = levelHeight
    }
    download({
      ...target,
      url: targetUrl,
      episodeName,
      quality: height ? formatQualityShort(height) : '',
    })
  }
  function step(t: number) {
    const v = video.current
    if (v && !live && duration && Number.isFinite(t)) {
      const target = Math.min(duration, Math.max(0, t))
      v.currentTime = target
      setTime(target)
      setBuffer(v.buffered)
    }
  }
  function seekTo(time: number) {
    step(time)
    session.current?.noteSeek(time)
  }
  function skip(seconds: number) {
    const v = video.current
    if (!v || live || !duration || scrub.active.current || loadingIssue) return
    const from = v.currentTime
    const to = Math.min(duration, Math.max(0, from + seconds))
    if (from === to) return
    seekTo(to)
    setJump((last) => ({
      from: last && (last.to - last.from) * seconds > 0 ? last.from : from,
      to,
    }))
    clearTimeout(skipTimer.current)
    skipTimer.current = window.setTimeout(() => setJump(undefined), 800)
  }
  function showVolumeHud() {
    setVolumeHud(true)
    clearTimeout(volumeHudTimer.current)
    volumeHudTimer.current = window.setTimeout(() => setVolumeHud(false), 1200)
  }
  function setVol(value: number) {
    const level = Math.round(Math.max(0, Math.min(1, value)) * 100) / 100
    setSound((s) => ({ level: level || s.level, muted: level === 0 }))
  }
  function mute() {
    setSound((s) => ({ ...s, muted: !s.muted }))
  }
  function play(v: HTMLVideoElement) {
    keepPaused.current = false
    v.play().catch((e) => {
      if (v === video.current && e.name !== 'AbortError') notify(readable(e))
    })
  }
  function toggle() {
    const v = video.current!
    if (fault || plan.error) {
      if (index < 0 && episodes.length) setPanel('episodes')
      else {
        keepPaused.current = false
        retry()
      }
      return
    }
    if (!url) return
    const resume = scrub.toggleResume()
    if (resume !== undefined) {
      keepPaused.current = !resume
      setPaused(!resume)
    } else if (v.paused) play(v)
    else {
      keepPaused.current = true
      v.pause()
    }
  }
  function mark(end = false) {
    const now = video.current!.currentTime
    if (!duration) return
    if (!end) {
      setLoop([now])
      notify('循环起点 ' + clock(now))
    } else if (!loop.length || now <= loop[0] + 0.2) notify('请先设置一个更早的 A 点')
    else {
      setLoop([loop[0], now])
      notify('循环 ' + clock(loop[0]) + ' – ' + clock(now))
      step(loop[0])
    }
  }
  function surfaceClick(detail: number, x: number) {
    clearTimeout(clickTimer.current)
    if (castOpen) {
      setCastOpen(false)
      return
    }
    if (panel) {
      setPanel(null)
      return
    }
    if (touchInput.current) {
      const width = player.current!.clientWidth
      const direction = !live && duration ? (x < width / 3 ? -1 : x > (width * 2) / 3 ? 1 : 0) : 0
      if (direction && pendingTap.current === direction) {
        pendingTap.current = 0
        skip(direction * 10)
        return
      }
      pendingTap.current = direction
      const reveal = () => {
        pendingTap.current = 0
        if (!show) wake()
        else {
          clearTimeout(idleTimer.current)
          setVisibility('hidden')
        }
      }
      if (direction) clickTimer.current = window.setTimeout(reveal, 260)
      else reveal()
      return
    }
    if (detail === 0) toggle()
    else if (detail === 1) clickTimer.current = window.setTimeout(toggle, 200)
  }
  function surfaceDoubleClick() {
    if (touchInput.current) return
    clearTimeout(clickTimer.current)
    void full()
  }
  function wake() {
    setVisibility('visible')
    clearTimeout(idleTimer.current)
    idleTimer.current = window.setTimeout(() => setVisibility('idle'), 2900)
  }
  function exit() {
    swap.resetAll()
    pendingTrackSwitch.current = null
    record(true)
    close()
  }
  const flushProgress = useEffectEvent(() => record(true))
  useLayoutEffect(() => {
    window.addEventListener('pagehide', flushProgress)
    return () => {
      window.removeEventListener('pagehide', flushProgress)
      flushProgress()
    }
  }, [])
  function advanceFrame(direction: number) {
    const v = video.current!
    v.pause()
    step(v.currentTime + direction / 30)
  }
  usePlayerShortcuts(
    castOpen || browsing
      ? null
      : {
          escape: () => {
            if (scrub.active.current) scrub.cancel()
            else if (panel === 'lines' && linesOrigin) returnToPanel(true)
            else if (panel) dismissPanel(true)
            else if (fullscreen) void full()
            else exit()
          },
          ' ': toggle,
          arrowleft: () => skip(-10),
          arrowright: () => skip(10),
          arrowup: () => {
            setVol(vol + 0.05)
            showVolumeHud()
          },
          arrowdown: () => {
            setVol(vol - 0.05)
            showVolumeHud()
          },
          m: () => {
            mute()
            showVolumeHud()
          },
          f: full,
          a: () => mark(),
          b: () => mark(true),
          '[': () => setSpeed(speeds[Math.max(0, speeds.indexOf(speed) - 1)]),
          ']': () => setSpeed(speeds[Math.min(speeds.length - 1, speeds.indexOf(speed) + 1)]),
          n: () => {
            if (index + 1 < episodes.length) change(index + 1)
          },
          ',': () => advanceFrame(-1),
          '.': () => advanceFrame(1),
        },
    (key) => {
      if (
        visibility === 'visible' ||
        (key !== 'arrowleft' && key !== 'arrowright' && key !== 'arrowup' && key !== 'arrowdown' && key !== 'm')
      )
        wake()
    },
  )
  const show = !!(
    pictureInPicture ||
    castOpen ||
    panel ||
    busy ||
    fault ||
    visibility === 'visible' ||
    (visibility === 'idle' && paused) ||
    controlsHovered ||
    drag !== undefined
  )
  const macPlayer = platform.id === 'desktop' && isMac && !fullscreen
  const posterUrl = film.backdrop
  const isPreparingSwap = swap.notice?.kind === 'preparing'
  return (
    <div
      ref={player}
      inert={browsing}
      aria-hidden={browsing}
      data-active-slot={swap.activeSlot}
      data-wave-transition={swap.reveal ? (swap.reveal.reduced ? 'reduced' : swap.reveal.mode) : 'idle'}
      className={cn(
        'player fixed inset-0 z-10 bg-black',
        browsing && 'pointer-events-none opacity-0',
        !show && 'hide',
        macPlayer && 'mac-player',
        drag !== undefined && 'scrubbing',
      )}
      onPointerMove={(e) => {
        if (e.pointerType !== 'touch') wake()
      }}
      onPointerDownCapture={(e) => {
        touchInput.current = e.pointerType === 'touch'
        if (touchInput.current) setControlsHovered(false)
        if (e.target !== video.current || !touchInput.current) {
          clearTimeout(clickTimer.current)
          pendingTap.current = 0
          wake()
        }
        if (
          panel &&
          e.target instanceof Element &&
          !e.target.closest('.speed-control,video,.player-panel,.toolbar [aria-expanded]')
        )
          dismissPanel()
      }}
      onFocus={wake}
      onClickCapture={(e) => {
        if (e.detail > 0 && e.target instanceof Element) e.target.closest('button')?.blur()
      }}
    >
      {popup && platform.floatingPlayer && (
        <FloatingPlayer
          popup={popup}
          controls={platform.floatingPlayer}
          video={video}
          activeVideoKey={activeVideoKey}
          paused={paused}
          time={shownTime}
          duration={live ? 0 : duration}
          toggle={toggle}
          skip={skip}
          scrub={scrub}
          exit={endFloating}
          notify={notify}
        />
      )}
      <div className="video-stage absolute inset-0 z-0 isolate overflow-hidden bg-black">
        {slots.map((slot) => {
          const isActive = slot === swap.activeSlot
          const isWarming = swap.warmingSlot?.slot === slot
          const isRetiring = swap.retiringSlot?.slot === slot
          const mounted = isActive || isWarming || isRetiring
          const role = isActive ? 'active' : isWarming ? 'warming' : isRetiring ? 'retiring' : 'idle'
          const gen = isWarming
            ? swap.warmingSlot!.gen
            : isRetiring
              ? swap.retiringSlot!.gen
              : swap.activeGeneration
          const isWaveReveal =
            isActive &&
            swap.reveal?.mode === 'reveal' &&
            swap.reveal.slot === slot &&
            !swap.reveal.reduced
          const isReducedReveal =
            isActive &&
            swap.reveal?.mode === 'reveal' &&
            swap.reveal.slot === slot &&
            swap.reveal.reduced
          const slotZ = isActive ? 'z-[2]' : isRetiring ? 'z-[1]' : 'z-0'
          return (
            <motion.div
              key={slot}
              data-video-slot={slot}
              data-slot-role={role}
              className={cn(
                'video-slot absolute inset-0',
                slotZ,
                isActive ? 'pointer-events-auto' : 'pointer-events-none',
                isWaveReveal && 'is-wave-reveal',
              )}
              style={
                isWaveReveal
                  ? { maskImage: WAVE_MASK_IMAGE, WebkitMaskImage: WAVE_MASK_IMAGE }
                  : undefined
              }
              initial={false}
              animate={{ opacity: isWarming ? 0 : 1 }}
              transition={
                isReducedReveal
                  ? { duration: 0.18, ease: 'easeOut' }
                  : { duration: 0 }
              }
            >
              {mounted && (
                <video
                  key={videoKey(slot, gen)}
                  ref={swap.slotRefCallbacks[slot]}
                  data-slot={slot}
                  className="block size-full touch-manipulation"
                  preload="auto"
                  poster={isActive && posterUrl ? media(posterUrl, true) : undefined}
                  style={{ objectFit: fits[mode] }}
                  crossOrigin="anonymous"
                  playsInline
                  muted={!isActive || vol === 0}
                  aria-hidden={!isActive || undefined}
                  tabIndex={isActive ? undefined : -1}
                  onClick={isActive ? (e) => surfaceClick(e.detail, e.clientX) : undefined}
                  onDoubleClick={isActive ? surfaceDoubleClick : undefined}
                  onDurationChange={(e) => {
                    if (swap.currentSlot() !== slot) return
                    setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)
                  }}
                  onTimeUpdate={(e) => {
                    if (swap.currentSlot() !== slot) return
                    const v = e.currentTarget
                    if (fastMp4 && !v.src) return
                    setTime(v.currentTime)
                    if (!live) setBuffer(v.buffered)
                    if (scrub.active.current) return
                    if (loop.length === 2 && v.currentTime >= loop[1]) step(loop[0])
                    record()
                  }}
                  onProgress={(e) => {
                    if (swap.currentSlot() !== slot) return
                    const v = e.currentTarget
                    setBuffer(v.buffered)
                  }}
                  onPlay={() => {
                    if (swap.currentSlot() !== slot) return
                    keepPaused.current = false
                    setPaused(false)
                    wake()
                  }}
                  onPlaying={() => {
                    if (swap.currentSlot() !== slot) return
                    setPaused(false)
                    setFault('')
                  }}
                  onPause={(e) => {
                    if (swap.currentSlot() !== slot) return
                    const v = e.currentTarget
                    if (scrub.active.current || !v.paused || (fastMp4 && !v.src)) return
                    if (!v.ended && !v.error && !session.current?.failed) keepPaused.current = true
                    setPaused(true)
                    if (!v.seeking && v.readyState >= 2) setPhase('ready')
                    wake()
                    record(true)
                  }}
                  onSeeked={(e) => {
                    if (swap.currentSlot() !== slot) return
                    setTime(e.currentTarget.currentTime)
                    setBuffer(e.currentTarget.buffered)
                  }}
                  onEnded={() => {
                    if (swap.currentSlot() !== slot) return
                    if (scrub.active.current) return
                    swap.cancelSwap(true)
                    pendingTrackSwitch.current = null
                    record(true, true)
                    if (prefs.autoNext && !repeat && index + 1 < episodes.length) change(index + 1)
                  }}
                  loop={repeat}
                >
                  {isActive && subtitles.source && (
                    <SubtitleTrack
                      key={subtitles.source}
                      source={subtitles.source}
                      offset={subtitles.offset}
                      onText={setCaptionText}
                      notify={notify}
                    />
                  )}
                </video>
              )}
            </motion.div>
          )
        })}
        <WaveSheen reveal={swap.reveal} />
      </div>
      <div className="swap-pill-anchor pointer-events-none absolute top-[66px] right-4 left-4 z-[4] flex flex-col items-center gap-2">
        <SwapPill notice={swap.notice} onCancel={cancelActiveSwitch} />
        <VolumeHud visible={volumeHud && !loadingIssue} volume={vol} />
      </div>
      {subtitles.enabled && subtitles.source && captionText && (
        <div className="caption-overlay pointer-events-none absolute z-[1] text-center text-[clamp(17px,2.1vw,38px)] leading-[1.65] font-[540] text-white [text-shadow:0_1px_3px_#000,0_0_6px_#000]">
          <span>{captionText}</span>
        </div>
      )}
      <header
        className={cn(
          'player-top absolute top-0 right-0 left-0 z-[3] gap-3.5 px-6 py-[15px] transition-opacity duration-[240ms]',
          macPlayer ? 'pl-[92px]' : 'max-[700px]:px-3',
          'max-[700px]:gap-1',
        )}
        data-tauri-drag-region={
          platform.id === 'desktop' ? (fullscreen ? 'false' : 'deep') : undefined
        }
        onPointerEnter={(e) => setControlsHovered(e.pointerType !== 'touch')}
        onPointerLeave={() => setControlsHovered(false)}
      >
        <Icon icon={ChevronLeft} size={23} label="返回" shortcut={fullscreen ? undefined : 'Esc'} onClick={exit} />
        <strong className="min-w-0 text-[17px] font-semibold">{name}</strong>
        {compatibility.enabled && <span className="max-w-[20vw] text-[13px] text-[#cbcbd0]">兼容播放</span>}
        <div className="spacer" />
        {url && (
          <CastButton
            url={url}
            title={name}
            video={video}
            notify={notify}
            open={castOpen}
            setOpen={(open) => {
              if (open) dismissPanel()
              setCastOpen(open)
            }}
          />
        )}
        <Icon icon={Camera} label="保存截图" onClick={screenshot} />
        {togglePin && !fullscreen && (
          <Icon icon={Pin} active={pinned} aria-pressed={pinned} label={pinned ? '取消置顶' : '窗口置顶'} onClick={togglePin} />
        )}
        {film.source.kind !== 'file' && (
          <Icon
            icon={Heart}
            aria-pressed={liked}
            active={liked}
            label={liked ? '取消收藏' : '收藏'}
            onClick={() => actions.favorite(film, group)}
          />
        )}
        {platform.downloads &&
          !live &&
          url &&
          !url.startsWith('local:') &&
          !url.startsWith('blob:') && <Icon icon={Download} label="下载当前视频" onClick={downloadCurrent} />}
      </header>
      {loadingIssue ? (
        <motion.div
          className="play-state"
          initial={{ opacity: 0, scale: 0.97 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.16, ease: kuriEase }}
        >
          <p role="alert" className="min-w-0">
            {loadingIssue}
          </p>
          <div className="row flex-wrap justify-center [&>small]:basis-full">
            {compatibility.available && (
              <button className="primary small" onClick={changePlaybackMode}>
                {compatibility.enabled ? '原生播放' : '兼容播放'}
              </button>
            )}
            <button className="secondary" onClick={retry}>
              重新加载
            </button>
            {hasLines && (
              <button className="secondary" onClick={() => openLines('quality')}>
                切换片源
              </button>
            )}
            {index < 0 && hasSelection && (
              <button className="secondary" onClick={() => setPanel('episodes')}>
                选集
              </button>
            )}
          </div>
        </motion.div>
      ) : busy ? (
        compatibility.enabled && !address ? (
          <motion.div
            className="play-state"
            role="status"
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            transition={{ duration: 0.16, ease: kuriEase }}
          >
            <LoaderCircle className="spin" size={30} />
            <p>正在准备兼容播放</p>
            <button className="secondary" onClick={exit}>
              取消
            </button>
          </motion.div>
        ) : phase === 'starting' ? (
          <div className="play-intro" role="status">
            {film.image && (
              <>
                <div className="play-haze" aria-hidden>
                  <Artwork film={film} group={group} sources={sources} eager landscape />
                </div>
                <div className="play-poster" aria-hidden>
                  <Artwork film={film} group={group} sources={sources} eager />
                </div>
              </>
            )}
            <strong>{episodes.length > 1 && current ? current.name : film.title}</strong>
            <span className="row">
              <LoaderCircle className="spin" size={16} />
              {start.current > 0 ? '正在从 ' + clock(start.current) + ' 继续播放' : '正在加载'}
            </span>
          </div>
        ) : (
          <div
            className="pointer-events-none absolute inset-0 z-[1] grid place-items-center"
            role="status"
            aria-label="正在缓冲"
          >
            <LoaderCircle className="center-play spin" size={38} />
          </div>
        )
      ) : (
        show &&
        !panel &&
        !castOpen &&
        drag === undefined && (
          <button
            className="center-play touch-transport"
            aria-label={paused ? '继续播放' : '暂停视频'}
            onClick={toggle}
          >
            {paused ? <Play fill="currentColor" /> : <Pause fill="currentColor" />}
          </button>
        )
      )}
      {jump && drag === undefined && !loadingIssue && (
        <div className="seek-feedback" data-side={jump.to < jump.from ? 'left' : 'right'} role="status">
          <strong>
            {jump.to > jump.from ? '+' : ''}
            {Math.round(jump.to - jump.from)} 秒
          </strong>
          <span>{clock(jump.to)}</span>
        </div>
      )}
      <div
        className="controls absolute right-0 bottom-0 left-0 z-[2] bg-[linear-gradient(transparent,#000b_48%,#000d)] px-7 pt-[55px] pb-[18px] transition-opacity duration-[240ms] max-[970px]:px-4 max-[970px]:pt-11 max-[970px]:pb-3.5"
        onPointerEnter={(e) => setControlsHovered(e.pointerType !== 'touch')}
        onPointerLeave={() => setControlsHovered(false)}
      >
        {loop.length > 0 && (
          <button className="loop-label bg-[#111d]" onClick={() => setLoop([])}>
            A {clock(loop[0])} {loop.length === 2 ? ' – B ' + clock(loop[1]) : ' · 按 B 设终点'}{' '}
            <X size={14} />
          </button>
        )}
        {!live && !!duration && (
          <Timeline
            time={time}
            duration={duration}
            buffer={buffer}
            cached={cached}
            scrub={scrub}
            onStart={() => setJump(undefined)}
          />
        )}
        <div className="toolbar">
          <div className="transport">
            <Icon
              icon={paused ? Play : Pause}
              label={paused ? '播放' : '暂停'}
              shortcut="空格"
              onClick={toggle}
              size={24}
              className="play-toggle"
            />
            {!live && (
              <>
                <Icon
                  icon={RotateCcw}
                  className="skip-control"
                  label="快退 10 秒"
                  shortcut="←"
                  onClick={() => skip(-10)}
                />
                <Icon
                  icon={RotateCw}
                  className="skip-control"
                  label="快进 10 秒"
                  shortcut="→"
                  onClick={() => skip(10)}
                />
              </>
            )}
            {episodes.length > 1 && (
              <Icon
                icon={SkipForward}
                disabled={index + 1 >= episodes.length}
                label="下一集"
                shortcut="N"
                onClick={() => change(index + 1)}
              />
            )}
            <VolumeControl vol={vol} setVol={setVol} mute={mute} />
            <span className="time text-[13px] whitespace-nowrap tabular-nums">
              {live ? (
                '直播'
              ) : (
                <>
                  {clock(shownTime)}
                  <span className="text-white/65"> / {clock(duration)}</span>
                </>
              )}
            </span>
          </div>
          <div className="playback-tools">
            <SpeedControl
              trigger={speedTrigger}
              open={panel === 'speed'}
              setOpen={(open) => setPanel(open ? 'speed' : null)}
              speed={speed}
              setSpeed={setSpeed}
            />
            <SubtitleButton subtitles={subtitles} />
            {showQuality && (
              <button
                type="button"
                className={cn(
                  'icon quality-trigger',
                  qualityExpanded && 'on',
                  isPreparingSwap && 'is-preparing',
                )}
                aria-label="清晰度"
                aria-expanded={qualityExpanded}
                data-preparing={isPreparingSwap ? 'true' : undefined}
                data-tip={qualityExpanded ? undefined : '清晰度'}
                onKeyDown={(event) => {
                  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
                  event.preventDefault()
                  setLinesOrigin(null)
                  setPanel('quality')
                }}
                onClick={(e) => {
                  if (e.detail > 0) e.currentTarget.blur()
                  setLinesOrigin(null)
                  setPanel(
                    panel === 'quality' || (panel === 'lines' && linesOrigin !== 'options') ? null : 'quality',
                  )
                }}
              >
                <span className="max-w-20 truncate">{qualityButtonLabel}</span>
              </button>
            )}
            {hasSelection && (
              <Icon
                icon={ListVideo}
                caption="选集"
                label="选集"
                aria-expanded={panel === 'episodes'}
                active={panel === 'episodes'}
                onClick={() => {
                  setLinesOrigin(null)
                  setPanel(panel === 'episodes' ? null : 'episodes')
                }}
              />
            )}
            <Icon
              icon={Settings2}
              label="播放设置"
              aria-expanded={optionsExpanded}
              active={optionsExpanded}
              onClick={() => {
                setLinesOrigin(null)
                setPanel(panel === 'options' ? null : 'options')
              }}
            />
            <Icon
              icon={PictureInPicture2}
              label={pictureInPicture ? '退出画中画' : '画中画'}
              active={pictureInPicture}
              onClick={picture}
            />
            <Icon
              icon={fullscreen ? Minimize : Maximize}
              shortcut="F"
              label={fullscreen ? '退出全屏' : '全屏'}
              onClick={full}
            />
          </div>
        </div>
      </div>
      {panel && panel !== 'speed' && (
        <aside
          ref={panelRef}
          className={cn(
            'player-panel',
            (panel === 'quality' || panel === 'lines') && 'quality-panel',
            panel === 'lines' && 'lines-panel',
          )}
          aria-label={panelTitle}
          key={panel}
        >
          <div className="section-head">
            <div className="flex min-w-0 items-center gap-1.5">
              {panel === 'lines' && linesOrigin && (
                <Icon
                  label="返回"
                  tooltip={false}
                  icon={ChevronLeft}
                  size={18}
                  className="size-8"
                  onClick={(e) => returnToPanel(e.detail === 0)}
                />
              )}
              <h2 className="truncate">{panelTitle}</h2>
            </div>
            {panel === 'episodes' && !live && episodes.length > 1 && (
              <label className="row ml-auto cursor-pointer text-[13px]">
                自动连播
                <Switch name="自动播放下一集" checked={prefs.autoNext} onChange={toggleAutoNext} />
              </label>
            )}
            <Icon
              label="关闭面板"
              tooltip={false}
              size={17}
              className="size-8"
              icon={X}
              onClick={(e) => dismissPanel(e.detail === 0)}
            />
          </div>
          {panel === 'quality' || panel === 'lines' ? (
            <QualityPanel
              view={panel}
              fixedQuality={fixedQuality}
              routes={current?.routes ?? []}
              activeRoute={route}
              manualIndex={plan.choice.manual}
              selectedHeight={plan.choice.height}
              heights={plan.heights}
              displayRoutes={displayRoutes}
              activeHeight={activeHeight}
              activeLabel={activeLabel}
              trackLevels={tracks.levels}
              trackQuality={tracks.quality}
              hasLines={hasLines}
              preparing={swap.notice?.kind === 'preparing' ? swap.notice.target : undefined}
              onSelectQuality={(value, keyboard) => chooseStream('quality', value, keyboard)}
              onSelectFixed={(value, keyboard) => chooseStream('lines', value, keyboard)}
              onSelectTrack={(value, keyboard) => chooseTrackLevel(value, keyboard)}
              onSelectLine={(value, keyboard) => chooseStream('lines', value, keyboard)}
              onOpenLines={() => openLines('quality')}
              onDismiss={dismissPanel}
            />
          ) : panel === 'episodes' ? (
            <EpisodeList embedded episodes={episodes} current={index} onSelect={change} />
          ) : (
            <>
              <h4 className="pt-1.5">画面比例</h4>
              <Choices
                label="画面比例"
                variant="formats"
                items={formatItems}
                value={mode}
                onChoose={setMode}
              />
              {hasLines && current && (
                <div className="row mode-choice mt-[18px] justify-between">
                  <span>播放片源</span>
                  <button
                    type="button"
                    className="quality-source-entry secondary inline-flex items-center gap-1"
                    onClick={() => openLines('options')}
                  >
                    <span>切换片源 ({current.routes.length})</span>
                    <ChevronRight size={15} />
                  </button>
                </div>
              )}
              {compatibility.available && (
                <div className="row mode-choice mt-[18px] justify-between">
                  <span>本地解码</span>
                  <button className="secondary" onClick={changePlaybackMode}>
                    {compatibility.enabled ? '切换到原生播放' : '切换到兼容播放'}
                  </button>
                </div>
              )}
              {!live && (
                <>
                  <div className="row loop-heading items-baseline justify-between">
                    <h4 className="pt-1.5">循环</h4>
                    {!!loop.length && (
                      <button className="text-button pt-1 pr-0 pb-0 pl-2" onClick={() => setLoop([])}>
                        清除
                      </button>
                    )}
                  </div>
                  <div className="pills loop-options">
                    <button aria-pressed={repeat} onClick={() => setRepeat(!repeat)}>
                      <Repeat size={15} />
                      单集循环
                    </button>
                    <button onClick={() => mark()}>设 A 点</button>
                    <button onClick={() => mark(true)}>设 B 点</button>
                  </div>
                </>
              )}
              <TrackOptions tracks={tracks} />
              <SubtitleOptions subtitles={subtitles} />
            </>
          )}
        </aside>
      )}
    </div>
  )
}
