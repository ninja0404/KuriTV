export async function seedLibrary(page, entries) {
  await page.waitForFunction(() => document.querySelector('.scroll'))
  await page.evaluate(async (values) => {
    const open = indexedDB.open('kuritv')
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result)
      open.onerror = () => reject(open.error)
    })
    try {
      const tx = db.transaction('kv', 'readwrite')
      for (const [name, value] of Object.entries(values)) {
        tx.objectStore('kv').put({ key: 'kuritv.' + name, value })
      }
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve
        tx.onabort = () => reject(tx.error)
      })
    } finally {
      db.close()
    }
  }, entries)
}
