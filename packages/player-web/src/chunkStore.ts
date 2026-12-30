const prefix = 'kuritv-segments-'

function openStore(signal: AbortSignal) {
  const name = prefix + crypto.getRandomValues(new Uint32Array(4)).join('-')
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(name, 1)
    request.onupgradeneeded = () => request.result.createObjectStore('chunks')
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const close = () => {
        db.close()
        indexedDB.deleteDatabase(name)
      }
      if (signal.aborted) close()
      else signal.addEventListener('abort', close, { once: true })
      resolve(db)
    }
  })
}

// Deletion waits for open handles, so another tab can finish playing while orphaned stores are reclaimed.
async function cleanFragmentStores() {
  if (typeof indexedDB === 'undefined' || !indexedDB.databases) return
  for (const { name } of await indexedDB.databases()) {
    if (name?.startsWith(prefix)) indexedDB.deleteDatabase(name)
  }
}

void cleanFragmentStores().catch((error) => console.warn('未能清理临时分片缓存', error))

type StoredChunk = { id: number; stored: Promise<boolean> }

const MAX_CHUNK_STORE_BYTES = 384 * 1024 * 1024

export function createChunkStore(
  signal: AbortSignal,
  onUnavailable: () => void,
  onEvict?: (id: number) => void,
  maxBytes = MAX_CHUNK_STORE_BYTES,
) {
  let store: Promise<IDBDatabase> | undefined
  let nextId = 0
  let disabled = false
  let totalBytes = 0
  const entries: { id: number; bytes: number }[] = []
  const unavailable = () => {
    if (!disabled && !signal.aborted) onUnavailable()
    disabled = true
  }
  function removeEntry(id: number) {
    const idx = entries.findIndex((item) => item.id === id)
    if (idx >= 0) {
      totalBytes -= entries[idx].bytes
      entries.splice(idx, 1)
    }
  }
  function dropFromDb(id: number) {
    if (!store || signal.aborted) return
    void store
      .then((db) => {
        if (signal.aborted) return
        const tx = db.transaction('chunks', 'readwrite')
        tx.objectStore('chunks').delete(id)
      })
      .catch(() => {})
  }
  function evictOverflow() {
    while (totalBytes > maxBytes && entries.length > 1) {
      const victim = entries.shift()!
      totalBytes -= victim.bytes
      onEvict?.(victim.id)
      dropFromDb(victim.id)
    }
  }
  async function save(id: number, data: ArrayBuffer) {
    const db = await (store ??= openStore(signal))
    if (signal.aborted) return false
    return new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction('chunks', 'readwrite')
      tx.oncomplete = () => resolve(true)
      tx.onabort = () => reject(tx.error)
      tx.objectStore('chunks').put(data, id)
    })
  }
  async function read(chunk: StoredChunk) {
    if (!(await chunk.stored) || signal.aborted) return
    const db = await store!
    return new Promise<ArrayBuffer>((resolve, reject) => {
      const request = db.transaction('chunks').objectStore('chunks').get(chunk.id)
      request.onerror = () => reject(request.error)
      request.onsuccess = () => resolve(request.result)
    })
  }
  return {
    put(data: ArrayBuffer) {
      if (disabled || signal.aborted || !data.byteLength) return
      const id = ++nextId
      entries.push({ id, bytes: data.byteLength })
      totalBytes += data.byteLength
      evictOverflow()
      // Media workers may take ownership of the buffer before the database is ready.
      const stored = save(id, data.slice(0)).catch(() => {
        removeEntry(id)
        unavailable()
        return false
      })
      return { id, stored }
    },
    read: (chunk: StoredChunk) => read(chunk).catch(unavailable),
  }
}

export function createRangeCache(signal: AbortSignal, onUnavailable: () => void) {
  const spans: (StoredChunk & { start: number; end: number })[] = []
  const store = createChunkStore(signal, onUnavailable, (id) => {
    const index = spans.findIndex((span) => span.id === id)
    if (index >= 0) spans.splice(index, 1)
  })
  function after(offset: number) {
    let low = 0
    let high = spans.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (spans[mid].start <= offset) low = mid + 1
      else high = mid
    }
    return low
  }
  return {
    put(start: number, data: ArrayBuffer) {
      const entry = store.put(data)
      if (!entry) return
      const span = { ...entry, start, end: start + data.byteLength }
      spans.splice(after(start), 0, span)
      void span.stored.then((ok) => {
        if (!ok) {
          const index = spans.indexOf(span)
          if (index >= 0) spans.splice(index, 1)
        }
      })
    },
    next(offset: number) {
      return spans[after(offset)]?.start ?? Infinity
    },
    async read(offset: number) {
      const index = after(offset) - 1
      const span = spans[index]
      if (!span || offset >= span.end) return
      const data = await store.read(span)
      if (data) return data.slice(offset - span.start)
      if (spans[index] === span) spans.splice(index, 1)
    },
  }
}
