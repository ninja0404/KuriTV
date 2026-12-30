import type { Film } from '../../packages/core/src/model'
import { defaultSources, toSource } from '../../packages/core/src/sources.ts'

export const poster = 'https://cdn.test/poster.webp'
export const backdrop = 'https://cdn.test/backdrop.webp'

export const multiQualityFilm: Film = {
  key: 'orbit',
  title: '星轨',
  year: '2019',
  genre: '国漫',
  image: poster,
  note: '',
  summary: '',
  source: toSource(defaultSources.find((source) => source.kind === 'nasa')!),
  lines: [1080, 720, 480, 360, 240].map((height) => ({
    name: height + 'p',
    episodes: [{ name: '正片', url: 'https://video.test/orbit-' + height + '.mp4' }],
  })),
  canonical: {
    contentClass: 'feature',
    primaryKind: 'anime',
    secondaryKinds: ['movie'],
    confidence: 'high',
    genres: ['国漫'],
    regions: [],
    year: 2019,
    normTitle: '星轨',
  },
}

export const singleQualityFilm: Film = {
  ...multiQualityFilm,
  key: 'moon',
  title: '月影',
  year: '2021',
  lines: [{ name: '1080p', episodes: [{ name: '正片', url: 'https://video.test/moon-1080.mp4' }] }],
  canonical: { ...multiQualityFilm.canonical!, year: 2021, normTitle: '月影' },
}
