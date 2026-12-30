export const isPlaylist = (url: string) => /^[^?#]*\.m3u8(?:[?#]|$)/i.test(url)

async function readPrefix(response: Response, limit: number) {
  const reader = response.body?.getReader()
  if (!reader) return
  try {
    if (!response.ok) return
    const bytes = new Uint8Array(limit)
    let used = 0
    while (used < limit) {
      const { value, done } = await reader.read()
      if (done) break
      const chunk = value.subarray(0, limit - used)
      bytes.set(chunk, used)
      used += chunk.length
    }
    if (used) return bytes.subarray(0, used)
  } finally {
    await reader.cancel()
  }
}

export async function playlistLines(response: Response) {
  const limit = 64 * 1024
  const bytes = await readPrefix(response, limit)
  if (!bytes) return
  const lines = new TextDecoder().decode(bytes).trimStart().split(/\r?\n/)
  if (bytes.length === limit) lines.pop()
  return lines[0] === '#EXTM3U' ? lines : undefined
}

export function playlistTarget(path?: string) {
  if (!path?.includes('?')) return
  const target = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('url')
  if (target && /^https?:\/\//i.test(target)) return target
}
