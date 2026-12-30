import { useEffect, useEffectEvent, useRef, useState, type RefObject } from 'react'
import { Captions, Check } from 'lucide-react'
import { asVtt, readable } from '@kuritv/core'
import {
  createAssRenderer,
  isAssSubtitle as isAssSubtitleContent,
  supportsAssRenderer,
  type AssRendererHandle,
} from '@kuritv/player-web/ass'
import { Icon } from '../components'

function isAssSubtitle(fileName: string, content: string): boolean {
  const clean = content.replace(/^\uFEFF/, '')
  if (/^\s*WEBVTT(?:\s|$)/i.test(clean)) return false
  return /\.(?:ass|ssa)$/i.test(fileName) || isAssSubtitleContent(clean)
}

export function useSubtitles(notify: (message: string) => void) {
  const [source, setSource] = useState('')
  const [ass, setAss] = useState<{ content: string } | null>(null)
  const [enabled, setEnabled] = useState(true)
  const [offset, setOffset] = useState(0)
  const picker = useRef<HTMLInputElement>(null)
  const request = useRef(0)

  useEffect(
    () => () => {
      request.current++
    },
    [],
  )
  useEffect(
    () => () => {
      if (source) URL.revokeObjectURL(source)
    },
    [source],
  )

  async function load(file?: File) {
    if (!file) return
    const serial = ++request.current
    try {
      if (file.size > 6 * 1024 * 1024) throw Error('字幕文件超过 6 MB')
      const text = await file.text()
      if (request.current !== serial) return
      if (isAssSubtitle(file.name, text)) {
        if (!supportsAssRenderer()) throw Error('当前浏览器暂不支持 ASS / SSA 特效字幕')
        setSource('')
        setAss({ content: text })
        setEnabled(true)
        setOffset(0)
        return
      }
      const body = asVtt(text)
      if (request.current !== serial) return
      setAss(null)
      setSource(URL.createObjectURL(new Blob([body], { type: 'text/vtt' })))
      setEnabled(true)
      setOffset(0)
    } catch (error) {
      if (request.current === serial) notify(readable(error))
    }
  }

  function clear() {
    request.current++
    setSource('')
    setAss(null)
    setOffset(0)
  }

  return {
    source,
    ass,
    active: Boolean(source || ass),
    enabled,
    offset,
    picker,
    load,
    clear,
    open: () => picker.current?.click(),
    toggle: () => setEnabled((value) => !value),
    shift: (delta: number) => setOffset((value) => value + delta),
  }
}

type Subtitles = ReturnType<typeof useSubtitles>

export function useAssRenderer(
  video: RefObject<HTMLVideoElement | null>,
  subtitles: Subtitles,
  bindingKey: number | string,
  notify: (message: string) => void,
) {
  const renderer = useRef<AssRendererHandle | null>(null)
  const enabledRef = useRef(subtitles.enabled)
  // JASSUB offsets the playback clock, whereas VTT offsets cue times.
  const clockOffset = -subtitles.offset
  const offsetRef = useRef(clockOffset)
  enabledRef.current = subtitles.enabled
  offsetRef.current = clockOffset
  const report = useEffectEvent((message: string) => notify(message))

  useEffect(() => {
    const assTrack = subtitles.ass
    const el = video.current
    if (!assTrack || !el) return
    if (!supportsAssRenderer()) {
      report('当前浏览器暂不支持 ASS / SSA 特效字幕')
      return
    }
    let cancelled = false
    void createAssRenderer(el, assTrack.content)
      .then((handle) => {
        if (cancelled) {
          handle.dispose()
          return
        }
        renderer.current = handle
        handle.setVisible(enabledRef.current)
        handle.setOffset(offsetRef.current)
      })
      .catch((error) => {
        if (!cancelled) report(readable(error))
      })
    return () => {
      cancelled = true
      renderer.current?.dispose()
      renderer.current = null
    }
  }, [subtitles.ass, bindingKey, video])

  useEffect(() => {
    renderer.current?.setVisible(subtitles.enabled)
  }, [subtitles.enabled])

  useEffect(() => {
    renderer.current?.setOffset(clockOffset)
  }, [clockOffset])
}

export function SubtitleTrack({
  source,
  offset,
  onText,
  notify,
}: {
  source: string
  offset: number
  onText: (value: string) => void
  notify: (message: string) => void
}) {
  const track = useRef<HTMLTrackElement>(null)
  const applied = useRef<{ first: TextTrackCue; offset: number } | null>(null)
  const adjust = useEffectEvent(() => {
    const cues = track.current?.track.cues
    if (!cues?.length) return
    const delta = offset - (applied.current?.first === cues[0] ? applied.current.offset : 0)
    if (!delta) return
    for (const cue of Array.from(cues)) {
      cue.startTime += delta
      cue.endTime += delta
    }
    applied.current = { first: cues[0], offset }
  })
  const report = useEffectEvent((message: string) => notify(message))
  useEffect(() => {
    adjust()
  }, [offset])
  useEffect(() => {
    const element = track.current!
    const textTrack = element.track
    const sync = () => {
      onText(
        Array.from(textTrack.activeCues ?? [])
          .map((cue) => {
            const c = cue as VTTCue
            return c.getCueAsHTML?.().textContent ?? c.text
          })
          .join('\n'),
      )
    }
    const loaded = () => {
      if (!textTrack.cues?.length) report('字幕文件没有有效的时间轴')
      adjust()
      sync()
    }
    const failed = () => report('字幕加载失败')
    element.addEventListener('load', loaded)
    element.addEventListener('error', failed)
    textTrack.addEventListener('cuechange', sync)
    textTrack.mode = 'hidden'
    sync()
    return () => {
      element.removeEventListener('load', loaded)
      element.removeEventListener('error', failed)
      textTrack.removeEventListener('cuechange', sync)
      onText('')
    }
  }, [onText])
  return <track ref={track} kind="subtitles" label="外挂字幕" srcLang="zh" src={source} />
}

export function SubtitleButton({ subtitles }: { subtitles: Subtitles }) {
  const { active, enabled, toggle, open, picker, load } = subtitles
  return (
    <>
      <Icon
        icon={Captions}
        active={active && enabled}
        caption="字幕"
        label={active ? (enabled ? '隐藏字幕' : '显示字幕') : '导入 SRT / VTT / ASS 字幕'}
        onClick={active ? toggle : open}
      />
      <input
        type="file"
        hidden
        ref={picker}
        accept=".vtt,.srt,.ass,.ssa"
        onChange={(e) => {
          void load(e.target.files?.[0])
          e.target.value = ''
        }}
      />
    </>
  )
}

export function SubtitleOptions({ subtitles }: { subtitles: Subtitles }) {
  const { active, enabled, toggle, open, shift, offset } = subtitles
  return (
    <>
      <h4 className="pt-1.5">字幕</h4>
      <div className="pills">
        <button onClick={open}>
          <Captions size={16} />
          {active ? '更换字幕' : '载入字幕'}
        </button>
        {active && (
          <button aria-pressed={enabled} onClick={toggle}>
            {enabled && <Check size={14} />}显示字幕
          </button>
        )}
      </div>
      {active && (
        <div className="caption-timing row justify-between text-[13px] tabular-nums">
          <button className="text-[13px]" onClick={() => shift(-0.5)}>
            提前 0.5 秒
          </button>
          <span>
            {offset > 0 ? '+' : ''}
            {offset} 秒
          </span>
          <button className="text-[13px]" onClick={() => shift(0.5)}>
            延后 0.5 秒
          </button>
        </div>
      )}
    </>
  )
}
