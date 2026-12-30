import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { readable } from '@kuritv/core'
import { useRuntime } from '../runtime'

type PresentationVideo = HTMLVideoElement & {
  webkitSetPresentationMode?: (mode: string) => void
  webkitPresentationMode?: string
}

async function exitPicture(video: PresentationVideo) {
  if (document.pictureInPictureElement === video) await document.exitPictureInPicture()
  else if (video.webkitPresentationMode === 'picture-in-picture') video.webkitSetPresentationMode?.('inline')
}

export function usePlayerWindow(
  player: RefObject<HTMLDivElement | null>,
  video: RefObject<HTMLVideoElement | null>,
  fullscreen: boolean,
  notify: (message: string) => void,
  activeVideoKey: string,
  onPictureChange: (active: boolean, stopped?: boolean) => void,
  browsing: boolean,
) {
  const { platform } = useRuntime()
  const floating = platform.floatingPlayer
  const [popup, setPopup] = useState<Window>()
  const opened = useRef<Window>(undefined)
  const win = browsing ? undefined : platform.window
  const windowBusy = useRef(false)
  const enteredFullscreen = useRef(false)
  const initialPin = useRef<boolean>(undefined)
  const changedPin = useRef(false)
  const [pinned, setPinned] = useState(false)

  useEffect(() => {
    if (!fullscreen) enteredFullscreen.current = false
  }, [fullscreen])

  useEffect(() => {
    if (browsing && player.current && document.fullscreenElement === player.current)
      void document.exitFullscreen().catch((e) => notify(readable(e)))
  }, [browsing, player, notify])

  useEffect(() => {
    if (!win) return
    let disposed = false
    void win
      .isAlwaysOnTop()
      .then((top) => {
        if (disposed) return
        initialPin.current = top
        setPinned(top)
      })
      .catch((e) => notify(readable(e)))
    return () => {
      disposed = true
      if (changedPin.current && initialPin.current !== undefined)
        void win.setAlwaysOnTop(initialPin.current).catch((e) => notify(readable(e)))
      if (enteredFullscreen.current) void win.setFullscreen(false).catch((e) => notify(readable(e)))
      changedPin.current = false
      enteredFullscreen.current = false
      initialPin.current = undefined
    }
  }, [win])

  async function togglePin() {
    if (!win || windowBusy.current || initialPin.current === undefined) return
    windowBusy.current = true
    changedPin.current = !pinned !== initialPin.current
    try {
      await win.setAlwaysOnTop(!pinned)
      setPinned(!pinned)
    } catch (e) {
      changedPin.current = pinned !== initialPin.current
      notify(readable(e))
    } finally {
      windowBusy.current = false
    }
  }

  async function full() {
    if (windowBusy.current) return
    windowBusy.current = true
    const previous = enteredFullscreen.current
    try {
      if (win) {
        enteredFullscreen.current = !fullscreen
        await win.setFullscreen(!fullscreen)
      } else if (document.fullscreenElement) await document.exitFullscreen()
      else await player.current!.requestFullscreen()
    } catch (e) {
      enteredFullscreen.current = previous
      notify(readable(e))
    } finally {
      windowBusy.current = false
    }
  }

  useLayoutEffect(() => {
    const v = video.current as PresentationVideo | null
    if (!v) return
    let active = false
    const enter = () => {
      if (active) return
      active = true
      onPictureChange(true)
    }
    const leave = () => {
      if (!active) return
      active = false
      onPictureChange(false)
    }
    const syncPresentation = () => (v.webkitPresentationMode === 'picture-in-picture' ? enter() : leave())
    v.addEventListener('enterpictureinpicture', enter)
    v.addEventListener('leavepictureinpicture', leave)
    v.addEventListener('webkitpresentationmodechanged', syncPresentation)
    return () => {
      v.removeEventListener('enterpictureinpicture', enter)
      v.removeEventListener('leavepictureinpicture', leave)
      v.removeEventListener('webkitpresentationmodechanged', syncPresentation)
      if (!active) return
      leave()
      void exitPicture(v).catch((e) => notify(readable(e)))
    }
  }, [video, activeVideoKey, onPictureChange, notify])

  function endFloating(restore: boolean, systemClosed = false) {
    if (!opened.current || !floating) return
    opened.current = undefined
    setPopup(undefined)
    if (!restore) video.current?.pause()
    onPictureChange(false, !restore)
    if (!systemClosed) void floating.close(restore).catch((e) => notify(readable(e)))
  }

  useEffect(() => {
    if (!floating) return
    const listener = floating.onClose(() => endFloating(false, true))
    const dispose = () => {
      if (!opened.current) return
      opened.current = undefined
      void floating.close(false).catch((e) => notify(readable(e)))
    }
    window.addEventListener('pagehide', dispose)
    return () => {
      window.removeEventListener('pagehide', dispose)
      dispose()
      void listener.then((unlisten) => unlisten()).catch((e) => notify(readable(e)))
    }
  }, [floating, notify])

  async function picture() {
    const v = video.current as PresentationVideo | null
    if (!v) return
    if (floating) {
      if (opened.current) return endFloating(true)
      if (!v.videoWidth || !v.videoHeight) return notify('请等画面加载后再开启画中画')
      try {
        const child = window.open('about:blank', '_blank', 'popup,width=384,height=216')
        if (!child) throw Error('无法打开画中画窗口')
        opened.current = child
        await floating.size(v.videoWidth / v.videoHeight)
        if (opened.current !== child) return
        setPopup(child)
        onPictureChange(true)
      } catch (e) {
        if (opened.current) endFloating(true)
        notify(readable(e))
      }
      return
    }
    try {
      if (document.pictureInPictureElement === v || v.webkitPresentationMode === 'picture-in-picture')
        await exitPicture(v)
      else if (document.pictureInPictureEnabled) await v.requestPictureInPicture()
      else if (v.webkitSetPresentationMode) v.webkitSetPresentationMode('picture-in-picture')
      else notify('当前系统不支持画中画')
    } catch {
      notify('当前视频无法开启画中画')
    }
  }
  async function screenshot() {
    const v = video.current!
    try {
      if (!v.videoWidth) throw Error('尚无可截取的画面')
      const canvas = document.createElement('canvas')
      canvas.width = v.videoWidth
      canvas.height = v.videoHeight
      canvas.getContext('2d')!.drawImage(v, 0, 0)
      const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r))
      if (!blob) throw Error('无法生成截图')
      if (await platform.saveScreenshot(blob, 'KuriTV.png')) notify('截图已保存')
    } catch (e) {
      notify('无法保存截图 · ' + readable(e))
    }
  }

  return {
    popup,
    endFloating,
    pinned,
    full,
    picture,
    screenshot,
    togglePin: win ? togglePin : undefined,
  }
}
