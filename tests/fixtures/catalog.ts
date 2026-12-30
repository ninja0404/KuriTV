import { mergeCatalogGroups, rawFeatureKind, unrankedGroup } from '../../packages/core/src/films.ts'
import type { Film } from '../../packages/core/src/model'

export function fixtureGroups(films: Film[]) {
  const groups = films.map((film) => {
    const group = unrankedGroup(film)
    const kind = rawFeatureKind(film.genre)
    if (!film.canonical && kind) {
      group.canonical = { ...group.canonical, contentClass: 'feature', primaryKind: kind }
    }
    return group
  })
  return mergeCatalogGroups([], groups)
}
