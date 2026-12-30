import type { SetStateAction } from 'react'
import { create } from 'zustand'
import { KuriTvDatabase, type KvBackend, type Values } from './db'

export function storageKey(key: string) {
  return 'kuritv.' + key
}

function storageFailure() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('storagefailure'))
}

interface StorageState {
  values: Values
  status: 'loading' | 'ready' | 'error'
  hydrate(): Promise<void>
  updateItem<T>(id: string, next: SetStateAction<T>, fallback: T): void
  replaceItems(makeEntries: (current: Values) => Values): Promise<void>
  flush(): Promise<void>
}

export function createStorageStore(db: KvBackend) {
  let loading: Promise<void> | undefined
  let committed: Values = {}
  let deferred: (() => void)[] | undefined
  const pending = new Map<string, Promise<void>>()
  const channel =
    typeof window !== 'undefined' && typeof BroadcastChannel === 'function'
      ? new BroadcastChannel('kuritv.storage')
      : undefined

  const store = create<StorageState>((set, get) => ({
    values: {},
    status: 'loading',

    hydrate() {
      if (get().status === 'ready') return Promise.resolve()
      if (loading) return loading
      set({ status: 'loading' })
      loading = db
        .read()
        .then(
          (values) => {
            committed = { ...values }
            set({ values, status: 'ready' })
          },
          () => set({ status: 'error' }),
        )
        .finally(() => {
          loading = undefined
        })
      return loading
    },

    updateItem<T>(id: string, next: SetStateAction<T>, fallback: T) {
      if (get().status !== 'ready') throw Error('本地数据尚未加载')
      if (deferred) {
        deferred.push(() => get().updateItem(id, next, fallback))
        return
      }
      const { values } = get()
      const current = Object.hasOwn(values, id) ? (values[id] as T) : fallback
      const value = typeof next === 'function' ? (next as (previous: T) => T)(current) : next
      if (Object.is(value, current) && Object.hasOwn(values, id)) return

      const write = db
        .write({ [id]: value })
        .then(
          () => {
            committed[id] = value
            channel?.postMessage([id])
          },
          () => {
            if (pending.get(id) !== write) return
            const restored = { ...get().values }
            if (Object.hasOwn(committed, id)) restored[id] = committed[id]
            else delete restored[id]
            set({ values: restored })
            storageFailure()
          },
        )
        .finally(() => {
          if (pending.get(id) === write) pending.delete(id)
        })
      pending.set(id, write)
      set({ values: { ...values, [id]: value } })
    },

    async flush() {
      await Promise.all(pending.values())
    },

    async replaceItems(makeEntries) {
      if (get().status !== 'ready') throw Error('本地数据尚未加载')
      if (deferred) throw Error('正在导入备份，请稍后再试')
      deferred = []
      try {
        await get().flush()
        const entries = makeEntries(get().values)
        await db.write(entries)
        Object.assign(committed, entries)
        set({ values: { ...get().values, ...entries } })
        channel?.postMessage(Object.keys(entries))
      } finally {
        const updates = deferred
        deferred = undefined
        for (const update of updates) update()
      }
    },
  }))

  if (channel) {
    channel.onmessage = async ({ data: keys }) => {
      if (!Array.isArray(keys) || !keys.every((k) => typeof k === 'string' && k.startsWith('kuritv.'))) return
      try {
        const entries = await db.read(keys)
        const values = { ...store.getState().values }
        for (const [key, value] of Object.entries(entries)) {
          if (pending.has(key)) continue
          committed[key] = values[key] = value
        }
        store.setState({ values })
      } catch {
        storageFailure()
      }
    }
  }
  return store
}

export const useStorageStore = createStorageStore(new KuriTvDatabase())
