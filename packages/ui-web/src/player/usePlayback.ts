import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { external, readable, type Entry, type Film } from '@kuritv/core'
import { useRuntime } from '../runtime'
import type { Playing } from './Player'
import { focusedPlaybackTrigger, type Browse } from '../films'
import type { useLibrary } from '../library/useLibrary'

export function usePlayback(
  library: ReturnType<typeof useLibrary>,
  dismiss: () => void,
  notify: (message: string) => void,
) {
  const { platform } = useRuntime()
  const [playing, setPlaying] = useState<Playing>()
  const revokers = useRef<(() => void)[]>([])
  function releaseBlobs() {
    for (const fn of revokers.current) fn()
    revokers.current = []
  }

  useEffect(() => releaseBlobs, [])

  const returnFocus = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (playing) return
    const target = returnFocus.current
    returnFocus.current = null
    if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true })
  }, [playing])

  const openWatch = useEffectEvent((group: Film[], entry?: Entry, trigger?: HTMLElement | null) => {
    returnFocus.current = trigger ?? focusedPlaybackTrigger()
    setPlaying({ group, entry: entry ?? library.progress(group[0]) })
    dismiss()
  })
  const watch = useCallback(
    (group: Film[], entry?: Entry, trigger?: HTMLElement | null) => openWatch(group, entry, trigger),
    [],
  )

  const toggleFavorite = useEffectEvent((film: Film, group?: Film[]) =>
    library.favorite(film, group ?? playing?.group),
  )
  const favorite = useCallback((film: Film, group?: Film[]) => toggleFavorite(film, group), [])

  function closePlayer() {
    setPlaying(undefined)
    releaseBlobs()
  }

  async function choose() {
    if (!platform.chooseLocalFiles) return
    try {
      dismiss()
      const files = await platform.chooseLocalFiles()
      if (!files.length) return
      releaseBlobs()
      revokers.current = files.map((f) => f.revoke).filter((fn): fn is () => void => !!fn)
      const episodes = files.map(({ name, url }) => ({ name, url }))
      watch([external(episodes.length === 1 ? episodes[0].name : '本地播放列表', episodes, 'file')])
    } catch (e) {
      notify(readable(e))
    }
  }

  const actions = useMemo<Browse>(
    () => ({
      watch,
      sources: library.active,
      liked: library.liked,
      progress: library.progress,
      favorite,
    }),
    [watch, library.active, library.liked, library.progress, favorite],
  )
  return { playing, actions, closePlayer, choose }
}
