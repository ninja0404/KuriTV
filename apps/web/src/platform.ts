import type { ClearCacheResult, LocalMedia, PlatformAdapter, StorageUsage } from '@kuritv/core'
import { createBrowserNavigation } from '@kuritv/ui-web/router'
import { version as appVersion } from '../package.json'
import { createNodeConnection } from './node'

function defaultBase(): string {
  const env = (import.meta as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE
  return env?.trim() ? env.trim().replace(/\/+$/, '') : '/api'
}

async function estimateBrowserBytes(): Promise<number | undefined> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) return undefined
  try {
    const estimate = await navigator.storage.estimate()
    if (typeof estimate.usage === 'number' && Number.isFinite(estimate.usage)) {
      return estimate.usage
    }
  } catch {
    return undefined
  }
  return undefined
}

async function measureCacheStorageBytes(): Promise<number | null> {
  if (typeof caches === 'undefined') return 0
  try {
    const names = await caches.keys()
    let total = 0
    const opened = await Promise.all(names.map((name) => caches.open(name)))
    const pairs = (
      await Promise.all(
        opened.map(async (cache) => (await cache.keys()).map((req) => ({ cache, req }))),
      )
    ).flat()
    const concurrency = 8
    let cursor = 0
    async function worker() {
      while (cursor < pairs.length) {
        const { cache, req } = pairs[cursor++]
        const res = await cache.match(req)
        if (!res) continue
        const len = Number(res.headers.get('content-length'))
        if (Number.isFinite(len) && len > 0) {
          total += len
        } else {
          try {
            const blob = await res.clone().blob()
            total += blob.size
          } catch {
            // Opaque Cache Storage responses cannot be read; fall back to browser estimate.
          }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, pairs.length) }, worker))
    return total
  } catch {
    return null
  }
}

async function webStorageUsage(skipCaches = false): Promise<StorageUsage> {
  const [cacheBytes, browserEstimateBytes] = await Promise.all([
    skipCaches ? Promise.resolve(0) : measureCacheStorageBytes(),
    estimateBrowserBytes(),
  ])
  if (cacheBytes === null) return { cacheBytes: 0 }
  return { cacheBytes, browserEstimateBytes }
}

async function clearWebCache(): Promise<ClearCacheResult> {
  const before = await webStorageUsage()
  let clearedAll = false
  if (typeof caches !== 'undefined') {
    try {
      const names = await caches.keys()
      const deleted = await Promise.all(names.map((name) => caches.delete(name)))
      clearedAll = deleted.every(Boolean)
    } catch {
      // Cache Storage may be disabled in private browsing; memory caches still clear.
    }
  }
  const usage = await webStorageUsage(clearedAll)
  return {
    freedBytes: Math.max(0, before.cacheBytes - usage.cacheBytes),
    usage,
  }
}

export function createWebPlatform(): PlatformAdapter {
  return {
    id: 'web',
    appVersion,
    credentials: 'include',
    ...createNodeConnection(defaultBase()),
    navigation: typeof window !== 'undefined' ? createBrowserNavigation() : undefined,
    storage: {
      usage: webStorageUsage,
      clearCache: clearWebCache,
    },
    chooseLocalFiles() {
      return new Promise<LocalMedia[]>((resolve) => {
        const input = document.createElement('input')
        input.type = 'file'
        input.multiple = true
        input.accept = 'video/*,.mp4,.m4v,.mov,.webm,.mkv'
        let settled = false
        const finish = (items: LocalMedia[]) => {
          if (settled) return
          settled = true
          resolve(items)
        }
        input.addEventListener('change', () => {
          const files = Array.from(input.files ?? [])
          finish(
            files.map((file) => {
              const url = URL.createObjectURL(file)
              return { name: file.name, url, revoke: () => URL.revokeObjectURL(url) }
            }),
          )
        })
        input.addEventListener('cancel', () => finish([]))
        input.click()
      })
    },
    async saveScreenshot(png: Blob, filename = 'KuriTV.png') {
      const url = URL.createObjectURL(png)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      return true
    },
  }
}
