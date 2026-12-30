export function localMediaUrl(id: string, filename: string) {
  const extension = /\.(\w+)$/i.exec(filename)?.[1].toLowerCase()
  const part = extension === 'hls' ? 'index.m3u8' : 'media' + (extension ? '.' + extension : '')
  return 'local:' + id + '/' + part
}

export function parseLocalMedia(url?: string) {
  const match = url?.match(/^local:([a-zA-Z0-9_-]+)\/(index\.m3u8|media(?:\.(\w+))?)$/)
  if (!match) return
  const [, id, part, extension] = match
  const hls = part === 'index.m3u8'
  return {
    id,
    path: id + '/' + (hls ? part : 'media'),
    hls,
    mp4: extension === 'mp4' || extension === 'm4v',
    needsCompatibility: !hls && !['mp4', 'm4v', 'mov', 'webm'].includes(extension),
  }
}
