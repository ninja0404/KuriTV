import { isCollection, type Film, type Line } from '@kuritv/core'

export function hasEpisodes(film: Film) {
  return film.lines.some((line) => line.episodes.length > 1)
}

function episodeLine(film: Film, preferred = 0) {
  if (film.lines[preferred]?.episodes.length > 1) return preferred
  const index = film.lines.findIndex((line) => line.episodes.length > 1)
  return index < 0 ? preferred : index
}

function declaredEpisodes(film: Film, line: Line) {
  for (const value of [film.note, line.episodes[0]?.name, line.name]) {
    const match = value?.trim().match(/全\s*(\d{1,4})\s*集/)
    const count = match ? Number(match[1]) : 0
    if (count >= 2) return count
  }
}

export function collectionLabel(film: Film, line: Line) {
  const total = declaredEpisodes(film, line)
  return total ? `全${total}集 · 合集` : '全剧合集'
}

export function dramaFormat(film: Film, index = episodeLine(film)) {
  const line = film.lines[index]
  if (!line?.episodes.length) return ''
  if (line.episodes.length > 1) return line.episodes.length + ' 集'
  return isCollection(film, line) ? collectionLabel(film, line) : '仅 1 集'
}
