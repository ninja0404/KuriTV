import Dexie, { type EntityTable } from 'dexie'

export type Values = Record<string, unknown>

export interface KvBackend {
  read(keys?: string[]): Promise<Values>
  write(entries: Values): Promise<void>
}

type KvRecord = { key: string; value: unknown }

export class KuriTvDatabase extends Dexie implements KvBackend {
  kv!: EntityTable<KvRecord, 'key'>

  constructor(name = 'kuritv') {
    super(name, { chromeTransactionDurability: 'strict' })
    this.version(2).stores({ kv: 'key' })
    this.version(3)
      .stores({ kv: 'key' })
      .upgrade((tx) => tx.table('kv').bulkDelete(['kuritv.sources', 'kuritv.disabled']))
  }

  async read(keys?: string[]) {
    if (!this.isOpen()) await this.open()
    const rows = keys ? await this.kv.where('key').anyOf(keys).toArray() : await this.kv.toArray()
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]))
  }

  async write(entries: Values) {
    const rows = Object.entries(entries).map(([key, value]) => ({ key, value }))
    await this.transaction('rw', this.kv, (tx) => {
      const result = this.kv.bulkPut(rows)
      // pagehide 可能早于写入回调结束。单条立即提交，批量写入必须等待所有结果以便整体回滚。
      if (rows.length === 1) tx.idbtrans.commit?.()
      return result
    })
  }
}
