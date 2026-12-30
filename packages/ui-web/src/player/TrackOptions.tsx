import { useRef, useState, type RefObject } from 'react'
import type { PlaybackSession, TrackSnapshot } from '@kuritv/player-web'

export function useTracks(
  session: RefObject<PlaybackSession | null>,
  onTrackLevelApplied?: (level: number, label: string) => void,
) {
  const [levels, setLevels] = useState<string[]>([])
  const [activeLevel, setActiveLevel] = useState(-1)
  const [audios, setAudios] = useState<string[]>([])
  const [audio, setAudio] = useState(0)
  const [quality, setQuality] = useState(-1)
  const onAppliedRef = useRef(onTrackLevelApplied)
  onAppliedRef.current = onTrackLevelApplied

  function reset() {
    setLevels([])
    setActiveLevel(-1)
    setAudios([])
    setQuality(-1)
    setAudio(0)
  }
  function hydrate(snapshot: TrackSnapshot) {
    setLevels(snapshot.levels)
    setActiveLevel(snapshot.activeLevel)
    setAudios(snapshot.audios)
    setAudio(snapshot.audio)
    setQuality(-1)
  }
  function selectQuality(index: number) {
    if (quality !== index) session.current?.setQuality(index)
    setQuality(index)
  }
  function selectAudio(index: number) {
    session.current?.setAudioTrack(index)
    setAudio(index)
  }
  function handleLevelSwitched(level: number, label: string) {
    setActiveLevel(level)
    onAppliedRef.current?.(level, label)
  }

  return {
    reset,
    hydrate,
    events: {
      onLevels: setLevels,
      onLevelSwitched: handleLevelSwitched,
      onAudioTracks: setAudios,
      onAudioTrack: setAudio,
    },
    levels,
    activeLevel,
    quality,
    selectQuality,
    audios,
    audio,
    selectAudio,
  }
}

export function TrackOptions({ tracks }: { tracks: ReturnType<typeof useTracks> }) {
  const { audios, audio, selectAudio } = tracks
  return (
    <>
      {audios.length > 1 && <TrackList title="音轨" labels={audios} selected={audio} select={selectAudio} />}
    </>
  )
}

function TrackList({
  title,
  labels,
  selected,
  select,
}: {
  title: string
  labels: string[]
  selected: number
  select: (index: number) => void
}) {
  return (
    <>
      <h4 className="pt-1.5">{title}</h4>
      <div className="pills">
        {labels.map((label, index) => (
          <button key={index} aria-pressed={selected === index} onClick={() => select(index)}>
            {label}
          </button>
        ))}
      </div>
    </>
  )
}
