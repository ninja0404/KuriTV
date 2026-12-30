import { useEffect, useEffectEvent, useState } from 'react'
import { readable } from '@kuritv/core'
import { isMac, useRuntime } from '../runtime'

export function useFullscreen(notify: (message: string) => void) {
  const { window: win } = useRuntime().platform
  const [fullscreen, setFullscreen] = useState(false)
  const report = useEffectEvent((error: unknown) => notify(readable(error)))

  useEffect(() => {
    if (!win) {
      const sync = () => setFullscreen(!!document.fullscreenElement)
      sync()
      document.addEventListener('fullscreenchange', sync)
      return () => document.removeEventListener('fullscreenchange', sync)
    }

    let disposed = false
    let detach: (() => void) | undefined
    let revision = 0
    const sync = async () => {
      const current = ++revision
      try {
        const value = await win.isFullscreen()
        if (disposed || current !== revision) return
        setFullscreen(value)
        // macOS 在退出动画结束时才重置第一响应者，此时全屏状态可能早已更新。
        if (isMac && !value && !document.hasFocus()) await win.focusContent()
      } catch (error) {
        if (!disposed) report(error)
      }
    }
    void sync()
    if (isMac) window.addEventListener('blur', sync)
    void win
      .onResized(sync)
      .then((stop) => {
        if (disposed) stop()
        else detach = stop
      })
      .catch(report)
    return () => {
      disposed = true
      if (isMac) window.removeEventListener('blur', sync)
      detach?.()
    }
  }, [win])
  return fullscreen
}
