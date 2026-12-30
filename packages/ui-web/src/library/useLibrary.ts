import { useCallback, useMemo } from 'react'
import {
  cloneDefaultSources,
  defaultSources,
  groupId,
  mergeMissingDefaultSources,
  readable,
  savedFilm,
  sourceAccess,
  sourceUrlKey,
  toSource,
  type Entry,
  type Film,
  type ManagedSource,
  type Prefs,
  type Source,
} from '@kuritv/core'
import { storageKey, useStorageStore } from '../storage'
import type { Notify } from '../useNotifications'
import { useStored } from '../useStored'
import { useSourceHealth } from './useSourceHealth'

const DEFAULT_PREFS: Prefs = {
  autoNext: true,
  resume: true,
  remember: true,
  rememberSearch: true,
  speed: 1,
}

const INITIAL_SOURCES: ManagedSource[] = defaultSources as ManagedSource[]

export function useLibrary(notify: Notify) {
  const [prefs, setPrefs] = useStored('settings', DEFAULT_PREFS)
  const [history, setHistory] = useStored<Entry[]>('history', [])
  const [favorites, setFavorites] = useStored<Film[]>('favorites', [])
  const [sources, setSources] = useStored<ManagedSource[]>('sources', INITIAL_SOURCES)
  const {
    healthByUrl,
    batchProgress,
    singleCheckingUrls,
    checkSources,
    checkSingleSource,
    stopBatchCheck,
    clearSourceHealth,
  } = useSourceHealth()

  const active = useMemo<Source[]>(
    () => sources.filter((s) => s.enabled).map(toSource),
    [sources],
  )
  const positions = useMemo(() => new Map(history.map((e) => [groupId(e.film), e])), [history])
  const favoriteIds = useMemo(() => new Set(favorites.map(groupId)), [favorites])
  const progress = useCallback(
    (f: Film) => (prefs.resume ? positions.get(groupId(f)) : undefined),
    [prefs.resume, positions],
  )
  const liked = useCallback((f: Film) => favoriteIds.has(groupId(f)), [favoriteIds])

  function addSource(items: ManagedSource | readonly ManagedSource[]) {
    const incoming = Array.isArray(items) ? items : [items]
    if (!incoming.length) return
    setSources((old) => {
      const known = new Set(old.map((s) => sourceUrlKey(s.url)))
      const fresh: ManagedSource[] = []
      for (const item of incoming) {
        const key = sourceUrlKey(item.url)
        if (known.has(key)) continue
        known.add(key)
        fresh.push(item)
      }
      return fresh.length ? [...fresh, ...old] : old
    })
  }

  function updateSource(previousUrl: string, next: ManagedSource) {
    const prevKey = sourceUrlKey(previousUrl)
    const nextKey = sourceUrlKey(next.url)
    const existing = sources.find((s) => sourceUrlKey(s.url) === prevKey)
    setSources((old) => old.map((s) => (sourceUrlKey(s.url) === prevKey ? next : s)))
    if (existing && (prevKey !== nextKey || existing.kind !== next.kind)) {
      clearSourceHealth(prevKey === nextKey ? [prevKey] : [prevKey, nextKey])
    }
  }

  function toggleSource(url: string) {
    const key = sourceUrlKey(url)
    const target = sources.find((s) => sourceUrlKey(s.url) === key)
    if (!target) return
    const nextEnabled = !target.enabled
    setSources((old) => old.map((s) => (sourceUrlKey(s.url) === key ? { ...s, enabled: nextEnabled } : s)))
    if (nextEnabled && sourceAccess(target) === 'proxy') {
      notify('已启用「' + target.name + '」· 中国大陆需通过代理网络访问')
    }
  }

  function setSourcesEnabled(urls: readonly string[], enabled: boolean, scopeLabel?: string) {
    if (!urls.length) return
    const targetKeys = new Set(urls.map(sourceUrlKey))
    const previousStates = new Map<string, boolean>()
    let targetedCount = 0
    let newlyEnabledProxyCount = 0
    for (const source of sources) {
      const key = sourceUrlKey(source.url)
      if (!targetKeys.has(key)) continue
      targetedCount += 1
      if (source.enabled !== enabled) {
        previousStates.set(key, source.enabled)
        if (enabled && sourceAccess(source) === 'proxy') newlyEnabledProxyCount += 1
      }
    }
    if (!previousStates.size) return

    setSources((old) =>
      old.map((s) => (targetKeys.has(sourceUrlKey(s.url)) ? { ...s, enabled } : s)),
    )

    const verb = enabled ? '已启用' : '已关闭'
    const baseText =
      !scopeLabel || scopeLabel === '筛选结果'
        ? `${verb}当前 ${targetedCount} 个片源`
        : scopeLabel === '全部片源'
          ? `${verb}全部 ${targetedCount} 个片源`
          : `${verb}「${scopeLabel}」全部 ${targetedCount} 个片源`
    const suffix =
      enabled && newlyEnabledProxyCount > 0
        ? `（含 ${newlyEnabledProxyCount} 个需代理，大陆需通过代理网络访问）`
        : ''

    notify(baseText + suffix, () => {
      setSources((old) =>
        old.map((s) => {
          const key = sourceUrlKey(s.url)
          return previousStates.has(key) ? { ...s, enabled: previousStates.get(key)! } : s
        }),
      )
    })
  }

  function removeSource(url: string) {
    const key = sourceUrlKey(url)
    const index = sources.findIndex((s) => sourceUrlKey(s.url) === key)
    if (index < 0) return
    const removed = sources[index]
    setSources((old) => old.filter((s) => sourceUrlKey(s.url) !== key))
    clearSourceHealth([key])
    notify('已移除片源', () => {
      setSources((old) =>
        old.some((s) => sourceUrlKey(s.url) === key)
          ? old
          : [...old.slice(0, index), removed, ...old.slice(index)],
      )
    })
  }

  function restoreMissingDefaults() {
    const { next, added } = mergeMissingDefaultSources(sources)
    if (added > 0) {
      setSources(next)
      notify(`已补充 ${added} 个默认片源`)
    }
    return added
  }

  function resetDefaultSources() {
    clearSourceHealth()
    setSources(cloneDefaultSources())
    notify('已重置为默认片源')
  }

  function save(entry: Entry, group: Film[]) {
    if (entry.film.lines.some((line) => line.episodes.some((ep) => ep.url.startsWith('blob:')))) return
    entry = { ...entry, film: savedFilm(entry.film, group) }
    setHistory((old) => [entry, ...old.filter((v) => groupId(v.film) !== groupId(entry.film))].slice(0, 90))
  }

  function favorite(f: Film, group?: Film[]) {
    const id = groupId(f)
    const index = favorites.findIndex((v) => groupId(v) === id)
    if (index < 0) {
      setFavorites((old) => [savedFilm(f, group ?? []), ...old.filter((v) => groupId(v) !== id)])
      notify('已加入我的收藏')
      return
    }
    const removed = favorites[index]
    setFavorites((old) => old.filter((v) => groupId(v) !== id))
    notify('已取消收藏', () => {
      setFavorites((old) =>
        old.some((v) => groupId(v) === id) ? old : [...old.slice(0, index), removed, ...old.slice(index)],
      )
    })
  }

  function removeHistory(index: number) {
    const removed = history[index]
    const id = groupId(removed.film)
    setHistory((old) => old.filter((v) => groupId(v.film) !== id))
    notify('已移除观看记录', () => {
      setHistory((old) =>
        old.some((v) => groupId(v.film) === id)
          ? old
          : [...old.slice(0, index), removed, ...old.slice(index)].slice(0, 90),
      )
    })
  }

  async function exportData() {
    try {
      const { serializeBackup } = await import('./backup')
      const json = serializeBackup({ prefs, history, favorites, sources })
      const blob = new Blob([json], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = 'kuritv-backup.json'
      a.click()
      URL.revokeObjectURL(url)
      notify('已导出配置与记录')
    } catch (error) {
      notify(readable(error))
    }
  }

  async function importData(file: File) {
    try {
      const [raw, { parseBackup }] = await Promise.all([file.text(), import('./backup')])
      await useStorageStore.getState().replaceItems((values) => {
        const next = parseBackup(raw, {
          history: (values[storageKey('history')] as Entry[] | undefined) ?? [],
          favorites: (values[storageKey('favorites')] as Film[] | undefined) ?? [],
        })
        return {
          [storageKey('settings')]: next.prefs,
          [storageKey('history')]: next.history,
          [storageKey('favorites')]: next.favorites,
          [storageKey('sources')]: next.sources,
        }
      })
      clearSourceHealth()
      notify('已导入备份数据')
    } catch (error) {
      notify(readable(error))
    }
  }

  return {
    prefs,
    setPrefs,
    history,
    setHistory,
    removeHistory,
    favorites,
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
    liked,
    favorite,
    save,
    progress,
    exportData,
    importData,
  }
}
