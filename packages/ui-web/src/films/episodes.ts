import { isCollection, type Film } from '@kuritv/core'

export function hasEpisodes(film: Film) {
  return film.lines.some((line) => line.episodes.length > 1)
}

function episodeLine(film: Film, preferred = 0) {
  if (film.lines[preferred]?.episodes.length > 1) return preferred
  const index = film.lines.findIndex((line) => line.episodes.length > 1)
  return index < 0 ? preferred : index
}

export function dramaFormat(film: Film, index = episodeLine(film)) {
  const line = film.lines[index]
  if (!line?.episodes.length) return ''
  if (line.episodes.length > 1) return line.episodes.length + ' 集'
  return isCollection(film, line) ? '合集' : ''
}
