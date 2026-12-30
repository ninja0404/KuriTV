import { isCollection } from './facets'
import { filmId, sameWork, validDoubanId } from './films'
import type { Entry, Episode, Film, Line } from './model'
import { episodeCaption, episodeIndex, episodeNumber } from './playback'

export type Route = { film: Film; line: number; ep: number; url: string; height?: number }
export type Program = Episode & { number?: number; caption?: string; routes: Route[] }

const resolution =
  /(^|\D)(?:\d{3,4}\s*[x×*]\s*(\d{3,4})(?!\d)|(4320|2160|1440|1080|720|576|540|480|360|240|144)\s*[pi](?:\d{2,3})?(?![a-z\d])|([48])\s*k(?![a-z\d]))/i
const extra = /预告|花絮|片花|解说|先导|特辑/

function quality(text: string) {
  const match = text.normalize('NFKC').match(resolution)
  if (!match) return
  if (match[4]) return match[4] === '8' ? 4320 : 2160
  return Number(match[2] || match[3])
}

function partNumber(name: string) {
  const title = name
    .normalize('NFKC')
    .replace(resolution, '$1')
    .replace(/\(\s*\)|\[\s*\]|【\s*】/g, '')
  return episodeNumber(title)
}

function supplemental(line: Line, episode: Episode) {
  return extra.test(line.name) || extra.test(episode.name)
}

function normalized(name: string) {
  return name.normalize('NFKC').replace(/\s+/g, '').toLowerCase()
}

export function episodeQueue(group: Film[], collection = false) {
  const first = group[0]
  if (!first) return []
  const cms = first.source.kind === 'cms'
  const douban = group.map((film) => validDoubanId(film.douban)).find(Boolean)
  const lines = group
    .filter((film) => {
      const id = validDoubanId(film.douban)
      return !id || !douban || id === douban
    })
    .flatMap((film) =>
      film.lines.map((item, line) => ({
        film,
        item,
        line,
        whole: cms && isCollection(film, item),
        primary: item.episodes.filter((ep) => ep.url.trim() && !supplemental(item, ep)),
      })),
    )
  const whole = collection || !lines.some((line) => !line.whole && line.primary.length)
  const available = lines.filter((line) => !cms || (line.primary.length && line.whole === whole))
  const serial =
    cms &&
    !whole &&
    available.some(({ primary }) => primary.length > 1 || (partNumber(primary[0]?.name ?? '') ?? 0) > 1)
  const named = new Set<string>()
  if (serial) {
    for (const { primary } of available) {
      if (primary.length > 1) for (const ep of primary) named.add(normalized(ep.name))
    }
  }
  const combined = new Map<string, Program>()
  for (const { film, item, line } of available) {
    const seen = new Map<string, number>()
    const lineHeight = quality(item.name)
    item.episodes.forEach((episode, ep) => {
      const { name, url } = episode
      if (!url.trim()) return
      const bonus = cms && supplemental(item, episode)
      if (bonus && (!serial || item.episodes.length === 1)) return
      const number = cms && !whole && !bonus ? partNumber(name) : undefined
      if (serial && !number && item.episodes.length === 1 && !named.has(normalized(name))) return
      const single = cms ? !serial : item.episodes.length === 1
      const id = single ? 'main' : number ? 'n' + number : 'name:' + normalized(name)
      const duplicate = seen.get(id) ?? 0
      seen.set(id, duplicate + 1)
      const key = JSON.stringify([id, duplicate])
      const program: Program = combined.get(key) ?? {
        name: number ? '第' + String(number).padStart(2, '0') + '集' : name,
        url,
        number,
        routes: [],
      }
      if (number && !program.caption) {
        program.caption = episodeCaption(name)
        if (program.caption) program.name += '：' + program.caption
      }
      const duplicateRoute = program.routes.find((r) => r.url === url)
      const height = quality(name) ?? lineHeight
      if (duplicateRoute) duplicateRoute.height ??= height
      else program.routes.push({ film, line, ep, url, height })
      combined.set(key, program)
    })
  }
  const rows = [...combined.values()]
  if (serial) rows.sort((a, b) => (a.number ?? Infinity) - (b.number ?? Infinity))
  return rows
}

export function startEpisode(rows: Program[], entry?: Entry) {
  const first = rows[0]?.routes[0]
  if (!entry || !first) return first
  const previous = entry.film.lines[entry.line]
  const from = previous?.episodes[entry.ep]
  if (!from || !sameWork(first.film, entry.film)) return
  const cms = first.film.source.kind === 'cms'
  const douban = validDoubanId(entry.film.douban)
  if (
    douban &&
    rows.some((row) =>
      row.routes.some((r) => {
        const candidate = validDoubanId(r.film.douban)
        return candidate && candidate !== douban
      }),
    )
  )
    return
  if (cms && isCollection(first.film, first.film.lines[first.line]) !== isCollection(entry.film, previous))
    return
  if (cms && previous.episodes.length === 1 && supplemental(previous, from)) return
  for (const row of rows) {
    const exact = row.routes.find((route) => route.url === from.url)
    if (exact) return exact
  }
  const number = cms && partNumber(from.name)
  const singleFeature =
    cms && rows.length === 1 && !rows[0].number && previous.episodes.length === 1 && !number
  const row =
    rows[episodeIndex(rows, number ? { ...from, name: String(number) } : from)] ??
    (singleFeature ? rows[0] : undefined)
  if (!row) return undefined
  return (
    row.routes.find(
      (r) => filmId(r.film) === filmId(entry.film) && r.film.lines[r.line].name === previous.name,
    ) ?? row.routes[0]
  )
}
