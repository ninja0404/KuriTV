import { useEffect, useState } from 'react'
import { parseLocalMedia, readable } from '@kuritv/core'
import { useRuntime } from '../runtime'

type Result = { id: string; run: number; address?: string; error?: string }
export function useCompatibility(url?: string) {
  const { platform, compatibilityUrl } = useRuntime()
  const compat = platform.compat
  const local = parseLocalMedia(url)
  const id = compat && local && !local.hls ? local.id : undefined
  const [preference, setPreference] = useState<{ id: string; enabled: boolean }>()
  const [run, setRun] = useState(0)
  const [result, setResult] = useState<Result>()
  const enabled = !!id && (preference?.id === id ? preference.enabled : local!.needsCompatibility)
  const current = enabled && result?.id === id && result.run === run ? result : undefined
  useEffect(() => {
    setResult(undefined)
    if (!id || !enabled || !compat) return
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('')
    let disposed = false
    const stop = () => compat.stop(token).catch((e) => console.error('关闭兼容播放失败', readable(e)))
    compat
      .start(id, token)
      .then((path) => {
        if (disposed) return stop()
        setResult({ id, run, address: compatibilityUrl(path) })
      })
      .catch((e) => {
        if (!disposed) setResult({ id, run, error: readable(e) })
      })
    return () => {
      disposed = true
      void stop()
    }
  }, [id, enabled, run, compat, compatibilityUrl])
  return {
    available: !!id,
    enabled,
    address: current?.address,
    error: current?.error,
    toggle: () => {
      if (id) setPreference({ id, enabled: !enabled })
    },
    retry: () => setRun((n) => n + 1),
  }
}
