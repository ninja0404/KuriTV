import type { DownloadTarget, Entry, Film, Program, Source } from '@kuritv/core'

export function focusedPlaybackTrigger() {
  return document.querySelector<HTMLElement>('.app button:focus-visible')
}

export type Browse = {
  sources: Source[]
  download?: (target: DownloadTarget, episodes: Program[], height?: number) => void
  watch: (films: Film[], entry?: Entry, trigger?: HTMLElement | null) => void
  favorite: (film: Film, group?: Film[]) => void
  liked: (film: Film) => boolean
  progress: (film: Film) => Entry | undefined
}
