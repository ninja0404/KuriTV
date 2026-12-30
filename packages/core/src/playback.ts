import type { Episode, Entry } from './model'

export const speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3]

export function episodeCaption(title: string) {
  const caption = /^第\s*\d{1,4}\s*[集话]\s*:\s*(.+)$/.exec(title.normalize('NFKC').trim())?.[1]
  if (
    !caption ||
    /^(?:上|中|下)(?:篇|部|半集)?$|[(【][上中下][)】]$|花絮|预告|特辑|特别篇|合集/.test(caption)
  )
    return
  return caption
}

function episodeKey(title: string) {
  const normalized = title.normalize('NFKC').trim().toLowerCase()
  const base = episodeCaption(normalized) ? normalized.split(':')[0] : normalized
  const single = base.replace(/(?:完结|大结局|end|\((?:完结|大结局|end)\))$/, '').trimEnd()
  const match = /^(?:第|ep)?\s*(\d{1,4})(?:\s*[集话])?$/.exec(single)
  return Number(match?.[1]) || normalized.replace(/\s+/g, '')
}

export function episodeNumber(title: string): number | undefined {
  const key = episodeKey(title)
  return typeof key === 'number' ? key : undefined
}

export function episodeIndex(episodes: Episode[], from: Episode) {
  const exact = episodes.findIndex((item) => item.url === from.url)
  if (exact !== -1) return exact
  const key = episodeKey(from.name)
  return key ? episodes.findIndex((item) => episodeKey(item.name) === key) : -1
}

export function finished(entry: Entry) {
  return entry.duration > 0 && entry.time >= entry.duration - Math.min(5, entry.duration * 0.05)
}

export function resumeTime(entry?: Entry) {
  return entry && entry.time > 2 && !finished(entry) ? entry.time : 0
}

export function playbackPosition(current: number, last: number, target: number, live: boolean) {
  if (live) return 0
  return [current, target, last].find((n) => Number.isFinite(n) && n > 0) ?? 0
}

export function timelinePosition(x: number, width: number, thumb: number, duration: number) {
  if (width <= thumb) return 0
  return Math.min(duration, Math.max(0, (duration * (x - thumb / 2)) / (width - thumb)))
}

type BufferedRanges = {
  readonly length: number
  start(index: number): number
  end(index: number): number
}

export function bufferedAt(ranges: BufferedRanges, time: number) {
  for (let i = 0; i < ranges.length; i++) {
    if (time >= ranges.start(i) && time <= ranges.end(i)) return ranges.end(i)
  }
  return 0
}

export function mediaError(code: number | undefined, local: boolean) {
  if (!code) return '未能开始播放，请重新加载'
  if (code === 1) return ''
  if (code === 3) return '视频解码失败，请检查系统编解码支持或切换清晰度'
  if (local) return '本地文件已移除、不可读取或格式不受支持'
  if (code === 2) return '网络传输中断，请检查连接后重新加载'
  return '当前片源无法播放，请换源或重新加载'
}

export function streamError(type: string, status?: number, details?: string) {
  if (status === 401 || status === 403) return '片源拒绝访问，请切换片源（HTTP ' + status + '）'
  if (status === 404 || status === 410) return '视频资源不存在或已失效，请切换片源（HTTP ' + status + '）'
  if (status === 444) return '片源关闭了连接，请切换片源（HTTP 444）'
  if (status === 429) return '片源请求过于频繁，请稍后再试'
  if (status === 504 || details?.endsWith('TimeOut')) return '片源响应超时，请重新加载或切换片源'
  if (status && status >= 400) return '视频流请求失败（HTTP ' + status + '）'
  if (details === 'manifestParsingError' || details === 'levelParsingError' || details === 'levelEmptyError')
    return '片源未返回有效的播放列表，请切换片源'
  return type === 'networkError' ? mediaError(2, false) : '视频流无法解析，请切换片源或检查格式'
}
