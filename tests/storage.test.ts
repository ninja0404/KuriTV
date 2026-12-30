import { describe, expect, it, vi } from 'vitest'
import { KuriTvDatabase, type KvBackend, type Values } from '../packages/ui-web/src/storage/db'
import { createStorageStore, storageKey } from '../packages/ui-web/src/storage/store'

const history = storageKey('history')
const favorites = storageKey('favorites')
const limit = storageKey('downloadConcurrency')
const sources = storageKey('sources')
const disabled = storageKey('disabled')
const settings = storageKey('settings')

function memory(values: Values = {}) {
  const db: KvBackend = {
    read: vi.fn(async () => ({ ...values })),
    write: vi.fn(async (entries) => {
      Object.assign(values, entries)
    }),
  }
  return db
}

function gate<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { resolve, reject, promise }
}

describe('Dexie + Zustand 存储层', () => {
  it('读取期间禁止用空列表写回，读取完成时首次挂载即可取得持久化下载并发数', async () => {
    const db = memory()
    const read = gate<Values>()
    vi.mocked(db.read).mockReturnValueOnce(read.promise)
    const store = createStorageStore(db)
    const { hydrate, updateItem } = store.getState()
    const first = hydrate()
    expect(hydrate()).toBe(first)
    expect(store.getState().status).toBe('loading')
    expect(() => updateItem(favorites, ['新收藏'], [])).toThrow('尚未加载')
    expect(db.write).not.toHaveBeenCalled()
    read.resolve({ [favorites]: ['原收藏'], [limit]: 7 })
    await first
    expect(store.getState().status).toBe('ready')
    expect(store.getState().values[limit]).toBe(7)
    updateItem<string[]>(favorites, (old) => ['新收藏', ...old], [])
    await store.getState().flush()
    expect(db.write).toHaveBeenCalledWith({ [favorites]: ['新收藏', '原收藏'] })
    expect(db.read).toHaveBeenCalledTimes(1)
  })

  it('读库失败不进入工作区，允许重试且不覆盖原记录', async () => {
    const db = memory({ [history]: ['已有记录'] })
    vi.mocked(db.read).mockRejectedValueOnce(Error('blocked'))
    const store = createStorageStore(db)
    await store.getState().hydrate()
    expect(store.getState().status).toBe('error')
    await expect(store.getState().replaceItems(() => ({}))).rejects.toThrow('尚未加载')
    await store.getState().hydrate()
    expect(store.getState().status).toBe('ready')
    expect(store.getState().values[history]).toEqual(['已有记录'])
    expect(db.write).not.toHaveBeenCalled()
  })

  it('最后一笔进度立即提交，不等前一笔返回，早期写入失败不会回滚新进度', async () => {
    const db = memory({ [history]: [3] })
    const store = createStorageStore(db)
    await store.getState().hydrate()
    const first = gate<void>()
    vi.mocked(db.write).mockReturnValueOnce(first.promise)
    store.getState().updateItem(history, [6], [])
    store.getState().updateItem(history, [17], [])
    expect(db.write).toHaveBeenCalledTimes(2)
    first.reject(Error('aborted'))
    await store.getState().flush()
    expect(store.getState().values[history]).toEqual([17])
    const reopened = createStorageStore(db)
    await reopened.getState().hydrate()
    expect(reopened.getState().values[history]).toEqual([17])
  })

  it('连续写入失败还原最后已提交的值，不残留乐观更新', async () => {
    const db = memory({ [limit]: 3 })
    const store = createStorageStore(db)
    await store.getState().hydrate()
    vi.mocked(db.write).mockRejectedValue(Error('quota'))
    store.getState().updateItem(limit, 2, 3)
    store.getState().updateItem(limit, 5, 3)
    store.getState().updateItem(favorites, ['未保存'], [])
    await store.getState().flush()
    expect(store.getState().values).toEqual({ [limit]: 3 })
  })

  it('导入先等待在途写入，整批提交后才发布，导入期间的修改基于新数据执行', async () => {
    const db = memory({ [history]: ['旧记录'], [favorites]: ['旧收藏'] })
    const store = createStorageStore(db)
    await store.getState().hydrate()
    const writing = gate<void>()
    const importing = gate<void>()
    const started = gate<void>()
    const save = vi.mocked(db.write).getMockImplementation()!
    vi.mocked(db.write)
      .mockImplementationOnce(async (entries) => {
        await writing.promise
        await save(entries)
      })
      .mockImplementationOnce(async (entries) => {
        started.resolve()
        await importing.promise
        await save(entries)
      })
    const { replaceItems, updateItem, flush } = store.getState()
    updateItem(history, ['本机记录'], [])
    const next = { [history]: ['导入记录', '本机记录'], [favorites]: ['导入收藏'] }
    const applying = replaceItems((current) => ({
      [history]: ['导入记录', ...(current[history] as string[])],
      [favorites]: ['导入收藏'],
    }))
    expect(db.write).toHaveBeenCalledTimes(1)
    writing.resolve()
    await started.promise
    expect(db.write).toHaveBeenNthCalledWith(2, next)
    expect(store.getState().values).toEqual({ [history]: ['本机记录'], [favorites]: ['旧收藏'] })
    updateItem<string[]>(favorites, (old) => ['新收藏', ...old], [])
    await expect(replaceItems(() => ({}))).rejects.toThrow('正在导入')
    importing.resolve()
    await applying
    await flush()
    const reopened = createStorageStore(db)
    await reopened.getState().hydrate()
    expect(reopened.getState().values).toEqual({ ...next, [favorites]: ['新收藏', '导入收藏'] })
    expect(store.getState().values).toEqual(reopened.getState().values)
  })

  it('导入校验或事务失败时本地状态与重启后的数据都保持不变', async () => {
    const prior = { [history]: ['旧记录'], [favorites]: ['旧收藏'] }
    const db = memory({ ...prior })
    const store = createStorageStore(db)
    await store.getState().hydrate()
    const { replaceItems } = store.getState()
    await expect(
      replaceItems(() => {
        throw Error('无效备份')
      }),
    ).rejects.toThrow('无效备份')
    expect(db.write).not.toHaveBeenCalled()
    vi.mocked(db.write).mockRejectedValueOnce(Error('事务中止'))
    await expect(replaceItems(() => ({ [history]: [], [favorites]: [] }))).rejects.toThrow('事务中止')
    expect(store.getState().values).toEqual(prior)
    const reopened = createStorageStore(db)
    await reopened.getState().hydrate()
    expect(reopened.getState().values).toEqual(prior)
  })

  it('单键 kuritv.sources 区分未初始化与用户主动清空后的空列表', async () => {
    const db = memory()
    const store = createStorageStore(db)
    await store.getState().hydrate()
    expect(Object.hasOwn(store.getState().values, sources)).toBe(false)

    const fallback = [{ name: '默认源', kind: 'cms', url: 'https://a.example.org/vod', enabled: true }]
    store.getState().updateItem(sources, [], fallback)
    await store.getState().flush()
    expect(db.write).toHaveBeenCalledWith({ [sources]: [] })
    expect(Object.hasOwn(store.getState().values, sources)).toBe(true)
    expect(store.getState().values[sources]).toEqual([])

    const reopened = createStorageStore(db)
    await reopened.getState().hydrate()
    expect(Object.hasOwn(reopened.getState().values, sources)).toBe(true)
    expect(reopened.getState().values[sources]).toEqual([])
  })

  it('Dexie v3 升级仅清理废弃的 kuritv.sources 与 kuritv.disabled，保留其余用户数据', async () => {
    const kv = new Map<string, unknown>([
      [sources, [{ name: '旧源', kind: 'cms', url: 'https://old.test/vod', custom: true }]],
      [disabled, ['https://huyazy.net/api.php/provide/vod/']],
      [settings, { speed: 1.5 }],
      [favorites, ['收藏A']],
      [history, ['记录A']],
      [limit, 4],
    ])
    const db = new KuriTvDatabase('kuritv-upgrade-check')
    expect(db.verno).toBe(3)
    const versions = (db as unknown as { _versions: Array<{ _cfg: { version: number; contentUpgrade?: (tx: unknown) => Promise<void> | void } }> })._versions
    const v3 = versions.find((item) => item._cfg.version === 3)
    expect(v3?._cfg.contentUpgrade).toBeTypeOf('function')

    const tx = {
      table: (name: string) => {
        expect(name).toBe('kv')
        return {
          bulkDelete: async (keys: string[]) => {
            for (const key of keys) kv.delete(key)
          },
        }
      },
    }
    await v3!._cfg.contentUpgrade!(tx)

    expect(kv.has(sources)).toBe(false)
    expect(kv.has(disabled)).toBe(false)
    expect(kv.get(settings)).toEqual({ speed: 1.5 })
    expect(kv.get(favorites)).toEqual(['收藏A'])
    expect(kv.get(history)).toEqual(['记录A'])
    expect(kv.get(limit)).toBe(4)
  })
})
