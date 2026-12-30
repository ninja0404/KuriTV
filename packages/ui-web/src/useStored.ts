import { useCallback, useRef, type Dispatch, type SetStateAction } from 'react'
import { storageKey, useStorageStore } from './storage'

export function useStored<T>(key: string, initial: T): readonly [T, Dispatch<SetStateAction<T>>] {
  const id = storageKey(key)
  const fallback = useRef(initial)
  const value = useStorageStore(({ values }) =>
    Object.hasOwn(values, id) ? (values[id] as T) : fallback.current,
  )
  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => useStorageStore.getState().updateItem(id, next, fallback.current),
    [id],
  )
  return [value, setValue] as const
}
