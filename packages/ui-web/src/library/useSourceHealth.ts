import { useCallback, useEffect, useRef, useState } from 'react'
import { readable, sourceUrlKey, type ManagedSource, type SourceCheckResult } from '@kuritv/core'
import { useRuntime } from '../runtime'
import type { SourceHealth } from './SourceInfo'

const BATCH_FLUSH_MS = 80

export type BatchCheckProgress = {
  total: number
  checked: number
}

type BatchTask = {
  runId: number
  controller: AbortController
  keys: string[]
  completed: Set<string>
  previousByKey: Map<string, SourceHealth | undefined>
}

type SingleTask = {
  runId: number
  controller: AbortController
  previous: SourceHealth | undefined
}

function isAbortError(error: unknown) {
  return error instanceof DOMException
    ? error.name === 'AbortError'
    : error instanceof Error && error.name === 'AbortError'
}

function toHealth(result: SourceCheckResult): SourceHealth {
  if (result.ok) {
    return { status: 'ok', latencyMs: Math.max(0, Math.round(result.latencyMs)) }
  }
  return { status: 'error', error: result.error?.trim() || '连接失败' }
}

export function useSourceHealth() {
  const client = useRuntime()
  const [healthByUrl, setHealthByUrl] = useState<ReadonlyMap<string, SourceHealth>>(() => new Map())
  const [batchProgress, setBatchProgress] = useState<BatchCheckProgress | null>(null)
  const [singleCheckingUrls, setSingleCheckingUrls] = useState<ReadonlySet<string>>(() => new Set())

  const healthRef = useRef<Map<string, SourceHealth>>(new Map())
  const nextRunIdRef = useRef(0)
  const latestRunByUrlRef = useRef<Map<string, number>>(new Map())
  const batchTaskRef = useRef<BatchTask | null>(null)
  const singleTasksRef = useRef<Map<string, SingleTask>>(new Map())
  const pendingUpdatesRef = useRef<Map<string, SourceHealth>>(new Map())
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const updateHealth = useCallback((mutate: (draft: Map<string, SourceHealth>) => boolean | void) => {
    const next = new Map(healthRef.current)
    const changed = mutate(next)
    if (changed === false) return
    healthRef.current = next
    setHealthByUrl(next)
  }, [])

  const flushBatchUpdates = useCallback(() => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    if (pendingUpdatesRef.current.size) {
      const queued = pendingUpdatesRef.current
      pendingUpdatesRef.current = new Map()
      updateHealth((draft) => {
        for (const [key, value] of queued) draft.set(key, value)
      })
    }
    const task = batchTaskRef.current
    if (task) {
      setBatchProgress({ total: task.keys.length, checked: task.completed.size })
    }
  }, [updateHealth])

  const scheduleBatchFlush = useCallback(() => {
    if (flushTimerRef.current !== null) return
    flushTimerRef.current = setTimeout(flushBatchUpdates, BATCH_FLUSH_MS)
  }, [flushBatchUpdates])

  const syncSingleChecking = useCallback(() => {
    setSingleCheckingUrls(new Set(singleTasksRef.current.keys()))
  }, [])

  const restoreChecking = useCallback(
    (keys: readonly string[], runId: number, previousByKey: ReadonlyMap<string, SourceHealth | undefined>) => {
      updateHealth((draft) => {
        let changed = false
        for (const key of keys) {
          if (latestRunByUrlRef.current.get(key) !== runId) continue
          if (draft.get(key)?.status !== 'checking') continue
          latestRunByUrlRef.current.delete(key)
          const prev = previousByKey.get(key)
          if (prev) draft.set(key, prev)
          else draft.delete(key)
          changed = true
        }
        return changed
      })
    },
    [updateHealth],
  )

  const stopBatchCheck = useCallback(() => {
    const task = batchTaskRef.current
    if (!task) return
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current)
      flushTimerRef.current = null
    }
    pendingUpdatesRef.current.clear()
    batchTaskRef.current = null
    setBatchProgress(null)
    restoreChecking(task.keys, task.runId, task.previousByKey)
    task.controller.abort()
  }, [restoreChecking])

  const checkSources = useCallback(
    async (targets: readonly ManagedSource[]) => {
      const unique: ManagedSource[] = []
      const keys: string[] = []
      const seen = new Set<string>()
      for (const item of targets) {
        const key = sourceUrlKey(item.url)
        if (seen.has(key)) continue
        seen.add(key)
        unique.push(item)
        keys.push(key)
      }
      if (!unique.length) return

      if (batchTaskRef.current) stopBatchCheck()

      const previousByKey = new Map<string, SourceHealth | undefined>()
      let singleChanged = false
      for (const key of keys) {
        const activeSingle = singleTasksRef.current.get(key)
        if (activeSingle) {
          previousByKey.set(key, activeSingle.previous)
          singleTasksRef.current.delete(key)
          activeSingle.controller.abort()
          singleChanged = true
        } else {
          const current = healthRef.current.get(key)
          previousByKey.set(key, current?.status === 'checking' ? undefined : current)
        }
      }
      if (singleChanged) syncSingleChecking()

      const runId = ++nextRunIdRef.current
      const controller = new AbortController()
      const task: BatchTask = {
        runId,
        controller,
        keys,
        completed: new Set(),
        previousByKey,
      }
      batchTaskRef.current = task

      for (const key of keys) latestRunByUrlRef.current.set(key, runId)
      updateHealth((draft) => {
        for (const key of keys) draft.set(key, { status: 'checking' })
      })
      setBatchProgress({ total: unique.length, checked: 0 })

      try {
        await client.checkSourcesStream(
          unique,
          (result) => {
            const key = sourceUrlKey(result.url)
            if (batchTaskRef.current?.runId === runId && !task.completed.has(key)) {
              task.completed.add(key)
            }
            if (latestRunByUrlRef.current.get(key) === runId) {
              pendingUpdatesRef.current.set(key, toHealth(result))
            }
            scheduleBatchFlush()
          },
          controller.signal,
        )
        flushBatchUpdates()
      } catch (error) {
        flushBatchUpdates()
        if (controller.signal.aborted || isAbortError(error)) {
          restoreChecking(keys, runId, previousByKey)
        } else {
          const message = readable(error)
          updateHealth((draft) => {
            let changed = false
            for (const key of keys) {
              if (latestRunByUrlRef.current.get(key) !== runId) continue
              if (draft.get(key)?.status !== 'checking') continue
              draft.set(key, { status: 'error', error: message })
              changed = true
            }
            return changed
          })
        }
      } finally {
        flushBatchUpdates()
        restoreChecking(keys, runId, previousByKey)
        if (batchTaskRef.current?.runId === runId) {
          batchTaskRef.current = null
          setBatchProgress(null)
        }
      }
    },
    [client, flushBatchUpdates, restoreChecking, scheduleBatchFlush, stopBatchCheck, syncSingleChecking, updateHealth],
  )

  const checkSingleSource = useCallback(
    async (source: ManagedSource) => {
      const key = sourceUrlKey(source.url)
      const existing = singleTasksRef.current.get(key)
      if (existing) {
        singleTasksRef.current.delete(key)
        syncSingleChecking()
        restoreChecking([key], existing.runId, new Map([[key, existing.previous]]))
        existing.controller.abort()
        return
      }
      if (healthRef.current.get(key)?.status === 'checking') return

      const previous = healthRef.current.get(key)
      const previousMap = new Map<string, SourceHealth | undefined>([[key, previous]])
      const runId = ++nextRunIdRef.current
      const controller = new AbortController()
      latestRunByUrlRef.current.set(key, runId)
      singleTasksRef.current.set(key, { runId, controller, previous })
      syncSingleChecking()
      updateHealth((draft) => {
        draft.set(key, { status: 'checking' })
      })

      try {
        await client.checkSourcesStream(
          [source],
          (result) => {
            const resultKey = sourceUrlKey(result.url)
            if (resultKey !== key || latestRunByUrlRef.current.get(key) !== runId) return
            const next = toHealth(result)
            updateHealth((draft) => {
              draft.set(key, next)
            })
          },
          controller.signal,
        )
      } catch (error) {
        if (controller.signal.aborted || isAbortError(error)) {
          restoreChecking([key], runId, previousMap)
        } else {
          const message = readable(error)
          updateHealth((draft) => {
            if (latestRunByUrlRef.current.get(key) !== runId) return false
            if (draft.get(key)?.status !== 'checking') return false
            draft.set(key, { status: 'error', error: message })
          })
        }
      } finally {
        if (singleTasksRef.current.get(key)?.runId === runId) {
          singleTasksRef.current.delete(key)
          syncSingleChecking()
        }
        restoreChecking([key], runId, previousMap)
      }
    },
    [client, restoreChecking, syncSingleChecking, updateHealth],
  )

  const clearSourceHealth = useCallback(
    (urls?: readonly string[]) => {
      if (!urls) {
        if (flushTimerRef.current !== null) {
          clearTimeout(flushTimerRef.current)
          flushTimerRef.current = null
        }
        pendingUpdatesRef.current.clear()
        if (batchTaskRef.current) {
          const task = batchTaskRef.current
          batchTaskRef.current = null
          setBatchProgress(null)
          task.controller.abort()
        }
        if (singleTasksRef.current.size) {
          for (const task of singleTasksRef.current.values()) task.controller.abort()
          singleTasksRef.current.clear()
          syncSingleChecking()
        }
        latestRunByUrlRef.current.clear()
        updateHealth((draft) => {
          if (!draft.size) return false
          draft.clear()
        })
        return
      }

      const keys = urls.map(sourceUrlKey)
      let singleChanged = false
      for (const key of keys) {
        pendingUpdatesRef.current.delete(key)
        latestRunByUrlRef.current.delete(key)
        const task = singleTasksRef.current.get(key)
        if (task) {
          singleTasksRef.current.delete(key)
          task.controller.abort()
          singleChanged = true
        }
      }
      if (singleChanged) syncSingleChecking()
      updateHealth((draft) => {
        let changed = false
        for (const key of keys) {
          if (draft.delete(key)) changed = true
        }
        return changed
      })
    },
    [syncSingleChecking, updateHealth],
  )

  useEffect(
    () => () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      pendingUpdatesRef.current.clear()
      batchTaskRef.current?.controller.abort()
      batchTaskRef.current = null
      for (const task of singleTasksRef.current.values()) task.controller.abort()
      singleTasksRef.current.clear()
      latestRunByUrlRef.current.clear()
    },
    [],
  )

  return {
    healthByUrl,
    batchProgress,
    singleCheckingUrls,
    checkSources,
    checkSingleSource,
    stopBatchCheck,
    clearSourceHealth,
  }
}
