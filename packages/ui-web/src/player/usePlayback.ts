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
  const playerVisible = !!playing && playing.presentation !== 'pip-browsing'
  const setPictureInPicture = useCallback((active: boolean, stopped = false) => {
    setPlaying((current) => {
      if (!current || (stopped && current.presentation === 'pip-browsing')) return undefined
      return { ...current, presentation: active ? 'pip' : 'inline' }
    })
  }, [])
  const revokers = useRef<(() => void)[]>([])
  function releaseBlobs() {
    for (const fn of revokers.current) fn()
    revokers.current = []
  }

  useEffect(() => releaseBlobs, [])
  useEffect(() => {
    if (!playing) releaseBlobs()
  }, [playing])

  const returnFocus = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (playerVisible) return
    const target = returnFocus.current
    returnFocus.current = null
    if (target?.isConnected && !target.closest('[inert]')) target.focus({ preventScroll: true })
  }, [playerVisible])

  const openWatch = useEffectEvent((group: Film[], entry?: Entry, trigger?: HTMLElement | null) => {
    returnFocus.current = trigger ?? focusedPlaybackTrigger()
    releaseBlobs()
    const position = entry ?? library.progress(group[0])
    setPlaying((current) => ({
      id: (current?.id ?? 0) + 1,
      group,
      entry: position,
      presentation: 'inline',
    }))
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
    if (playing && playing.presentation !== 'inline') {
      setPlaying({ ...playing, presentation: 'pip-browsing' })
      return
    }
    setPlaying(undefined)
  }

  async function choose() {
    if (!platform.chooseLocalFiles) return
    try {
      dismiss()
      const files = await platform.chooseLocalFiles()
      if (!files.length) return
      const episodes = files.map(({ name, url }) => ({ name, url }))
      watch([external(episodes.length === 1 ? episodes[0].name : '本地播放列表', episodes, 'file')])
      revokers.current = files.map((f) => f.revoke).filter((fn): fn is () => void => !!fn)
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
  return { playing, playerVisible, setPictureInPicture, actions, closePlayer, choose }
}
