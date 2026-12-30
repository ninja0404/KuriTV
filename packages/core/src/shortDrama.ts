import { types } from './categories'
import type { ApiFilm, Line } from './model'
import { episodeNumber } from './playback'

const shortDramaGenres = new Set<string>([
  ...types.短剧.filter((genre) => genre !== '分集短剧'),
  '反转爽文',
])

function numberedSeries(line: Line) {
  const episodes = line.episodes
  return (
    episodes.length >= 30 &&
    episodes.every((item, i) => episodeNumber(item.name) === i + 1) &&
    new Set(episodes.map((e) => e.url)).size === episodes.length
  )
}

export function isShortDrama(film: ApiFilm) {
  const hasPlayable = film.lines.some((line) => line.episodes.length > 0)
  if (!hasPlayable) return false
  if (film.canonical) {
    if (film.canonical.primaryKind === 'short_drama') return true
    if (film.canonical.confidence === 'high') return false
  }
  const cast = film.cast?.trim()
  const credited = cast && !/^(?:未知|暂无|佚名|不详|无|待定|null|unknown|-+)$/i.test(cast)
  const serial = film.genre === '短剧' && film.lines.some(numberedSeries)
  const trope =
    /逆袭|重生|穿越|替嫁|穿书|穿成|甜宠|总裁|霸总|王妃|休夫|闪婚|千金|萌宝|豪门|首富|赘婿|神医|夫人|宠妻|弃妃|读心|奶团|娇妻|追妻|团宠|白月光/
  return (
    (shortDramaGenres.has(film.genre) || serial) &&
    /^(?:中国)?(?:大陆|内地)$/.test(film.area?.trim() ?? '') &&
    (credited || (serial && trope.test(film.title))) &&
    !/(?:漫剧|动态漫|动画|动漫|沙雕|AI短剧|[（(]AI[)）])/i.test(
      [film.title, film.tags, cast, film.note].join(' '),
    )
  )
}
