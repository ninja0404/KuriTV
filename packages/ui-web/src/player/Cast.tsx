import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import * as Popover from '@radix-ui/react-popover'
import {
  Airplay,
  Cast,
  ChevronRight,
  LoaderCircle,
  Monitor,
  Pause,
  Play,
  RefreshCw,
  Search,
  X,
} from 'lucide-react'
import { parseLocalMedia, readable, type CastDevice } from '@kuritv/core'
import { Icon } from '../components'
import { isMac, useRuntime } from '../runtime'

type Props = {
  url: string
  title: string
  video: RefObject<HTMLVideoElement | null>
  notify: (message: string) => void
  open: boolean
  setOpen: (open: boolean) => void
}
type AirVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker: () => void
  webkitCurrentPlaybackTargetIsWireless: boolean
}

// A late Stop must never stop the next episode's new connection.
let transport = Promise.resolve()
function enqueue(op: () => Promise<void>) {
  const result = transport.then(op)
  transport = result.catch(() => {})
  return result
}

export function CastButton(props: Props) {
  const { platform } = useRuntime()
  const supportsAir =
    isMac &&
    /^https:\/\//i.test(props.url) &&
    typeof HTMLVideoElement !== 'undefined' &&
    'webkitShowPlaybackTargetPicker' in HTMLVideoElement.prototype
  if (!platform.cast && !supportsAir) return null
  return <CastSession key={props.url} {...props} />
}

function CastSession({ url, title, video, notify, open, setOpen }: Props) {
  const { platform } = useRuntime()
  const castApi = platform.cast
  const dlnaEnabled = !!castApi
  const host = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLElement>(null)
  const [devices, setDevices] = useState<CastDevice[]>()
  const [target, setTarget] = useState('')
  const [paused, setPaused] = useState(false)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [address, setAddress] = useState('')
  const [airIssue, setAirIssue] = useState('')
  const local = url.startsWith('local:') || url.startsWith('blob:')
  const file = parseLocalMedia(url)
  const supported = file ? !file.hls : /^https?:\/\//i.test(url)
  const air = useRef<AirVideo | null>(null)
  const dlna = useRef(false)
  const alive = useRef(true)
  const visible = useRef(open)
  const busyRef = useRef(busy)
  busyRef.current = busy
  const autoScannedOpen = useRef(false)
  const supportsAir =
    isMac && /^https:\/\//i.test(url) && 'webkitShowPlaybackTargetPicker' in HTMLVideoElement.prototype

  const stopDlna = () => (castApi ? enqueue(() => castApi.control('stop')) : Promise.resolve())

  function fail(message: string) {
    if (!alive.current) return
    setError(message)
    if (!visible.current) notify(message)
  }
  function releaseAir() {
    const v = air.current
    if (!v) return
    air.current = null
    v.pause()
    v.removeAttribute('src')
    v.load()
    v.remove()
  }
  useLayoutEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      releaseAir()
      if (dlna.current) void stopDlna().catch(() => notify('未能确认电视已停止播放，请在电视上检查'))
    }
  }, [])
  useEffect(() => {
    visible.current = open
  }, [open])
  useEffect(() => {
    if (!open) {
      autoScannedOpen.current = false
      return
    }
    if (autoScannedOpen.current) return
    autoScannedOpen.current = true
    if (dlnaEnabled && supported && !target && !busyRef.current) scan()
  }, [open, dlnaEnabled, supported, target])
  useEffect(() => {
    if (!open || !supportsAir || target) return
    let cancelled = false
    setAddress('')
    setAirIssue('')
    const resolveAir = castApi?.airplayAddress ? castApi.airplayAddress(url) : Promise.resolve(url)
    resolveAir.then(
      (value) => {
        if (!cancelled) setAddress(value)
      },
      (err) => {
        if (!cancelled) setAirIssue('隔空播放不可用 · ' + readable(err))
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, supportsAir, target, url, castApi])

  function focusPanel() {
    const action = panel.current?.querySelector<HTMLButtonElement>('[data-cast-action]:enabled')
    const close = panel.current?.querySelector<HTMLButtonElement>('.section-head button')
    ;(action || close)?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (open) focusPanel()
  }, [open, target])

  async function run(action: string, op: () => Promise<void>) {
    if (busy) return
    setError('')
    setBusy(action)
    try {
      await op()
    } catch (e) {
      fail(readable(e))
    } finally {
      if (alive.current) setBusy('')
    }
  }
  function scan() {
    if (!castApi) return
    releaseAir()
    setDevices(undefined)
    void run('scan', async () => {
      const found = await castApi.devices()
      if (alive.current) setDevices(found)
    })
  }
  function connect(device: CastDevice) {
    if (!castApi) return
    releaseAir()
    void run(device.id, async () => {
      dlna.current = true
      try {
        await enqueue(() => castApi.start(device.id, file ? 'local:' + file.path : url, title))
      } catch (e) {
        dlna.current = false
        throw e
      }
      if (!alive.current) return
      video.current?.pause()
      setTarget(device.name)
      setPaused(false)
      if (!visible.current) notify('已投屏到 ' + device.name)
    })
  }
  function control(action: 'play' | 'pause' | 'stop') {
    void run(action, async () => {
      const v = air.current
      if (action === 'stop') {
        dlna.current = false
        try {
          if (v) releaseAir()
          else await stopDlna()
        } catch (e) {
          throw Error('未能确认电视已停止播放 · ' + readable(e))
        } finally {
          setTarget('')
          setDevices(undefined)
        }
        return
      }
      if (!v && castApi) await enqueue(() => castApi.control(action))
      else if (v && action === 'pause') v.pause()
      else if (v) await v.play()
      setPaused(action === 'pause')
    })
  }
  function airplay() {
    setError('')
    releaseAir()
    const v = document.createElement('video') as AirVideo
    air.current = v
    v.hidden = true
    v.playsInline = true
    v.preload = 'none'
    v.src = address
    host.current?.appendChild(v)
    function finish(message?: string) {
      if (air.current !== v) return
      releaseAir()
      setTarget('')
      if (message) fail(message)
    }
    v.onended = () => finish()
    v.onplay = () => {
      if (air.current === v) setPaused(false)
    }
    v.onpause = () => {
      if (air.current === v) setPaused(true)
    }
    v.onerror = () => finish('AirPlay 无法播放该视频，请检查设备和片源')
    v.addEventListener('webkitcurrentplaybacktargetiswirelesschanged', () => {
      if (air.current !== v) return
      if (!v.webkitCurrentPlaybackTargetIsWireless) return finish()
      video.current?.pause()
      setTarget('AirPlay')
      setPaused(true)
      v.play().catch(() => {
        if (air.current === v) fail('请点继续播放以启动 AirPlay')
      })
    })
    try {
      v.webkitShowPlaybackTargetPicker()
    } catch {
      finish('无法打开 AirPlay，请检查系统的隔空播放设置')
    }
  }

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <div
        className="cast relative flex flex-none [&_video[hidden]]:hidden"
        ref={host}
        data-tauri-drag-region={platform.id === 'desktop' ? 'false' : undefined}
      >
        <Popover.Trigger asChild>
          <Icon icon={Cast} label={target ? '正在投屏' : '投屏'} active={open || !!target} />
        </Popover.Trigger>
        <Popover.Portal container={host.current ?? undefined}>
          <Popover.Content
            side="bottom"
            align="end"
            sideOffset={10}
            collisionPadding={14}
            asChild
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              focusPanel()
            }}
            onEscapeKeyDown={(event) => {
              event.stopPropagation()
            }}
          >
            <section
              ref={panel}
              className="menu cast-panel z-20 grid max-h-[calc(100vh-166px)] w-[min(312px,85vw)] grid-cols-1 gap-[3px] overflow-auto overscroll-contain rounded-panel p-2.5"
              role="dialog"
              aria-label="投屏"
            >
              <div className="section-head mx-1 mb-[3px] ml-2">
                <h2 className="text-[16px]">{target ? '正在投屏' : '投屏'}</h2>
                <Popover.Close asChild>
                  <Icon
                    icon={X}
                    size={17}
                    className="size-7 justify-center p-0"
                    label="关闭投屏面板"
                  />
                </Popover.Close>
              </div>
              {!supported ? (
                <small className="mx-2 my-1.5">
                  {local ? '离线分片或本地视频暂不支持投屏' : '当前视频无法直接投屏'}
                </small>
              ) : target ? (
                <>
                  <div className="cast-target mx-2 mb-2.5 flex items-center gap-3" role="status">
                    <Cast size={21} />
                    <div className="label grid min-w-0 gap-1.5">
                      <b className="truncate">{target}</b>
                      <small className="truncate">{title}</small>
                    </div>
                  </div>
                  <div className="row m-1">
                    <button
                      className="secondary flex-1 justify-center gap-1.5 px-2.5"
                      data-cast-action
                      disabled={!!busy}
                      onClick={() => control(paused ? 'play' : 'pause')}
                    >
                      {paused ? <Play size={16} /> : <Pause size={16} />}{' '}
                      {paused ? '继续播放' : '暂停投屏'}
                    </button>
                    <button
                      className="secondary flex-1 justify-center gap-1.5 px-2.5"
                      disabled={!!busy}
                      onClick={() => control('stop')}
                    >
                      结束投屏
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {dlnaEnabled && (
                    <>
                      <button
                        className="cast-option gap-2.5 rounded-choice px-2.5 py-3"
                        data-cast-action
                        disabled={!!busy}
                        onClick={scan}
                      >
                        {busy === 'scan' ? (
                          <LoaderCircle className="spin" size={18} />
                        ) : devices ? (
                          <RefreshCw size={17} />
                        ) : (
                          <Search size={18} />
                        )}
                        {busy === 'scan' ? '正在搜索电视…' : devices ? '重新搜索' : '搜索同一网络的电视'}
                        <small>DLNA</small>
                      </button>
                      {devices?.length === 0 && (
                        <small className="mx-2 my-1.5" role="status">
                          未找到电视，请确认两台设备在同一局域网，且电视已开启 DLNA。
                        </small>
                      )}
                      {!!devices?.length && (
                        <div className="cast-devices grid max-h-[min(234px,34vh)] grid-cols-1 overflow-auto overscroll-contain">
                          {devices.map((d) => (
                            <button
                              className="cast-option gap-2.5 rounded-choice px-2.5 py-3 focus-visible:-outline-offset-2"
                              key={d.id}
                              disabled={!!busy}
                              onClick={() => connect(d)}
                            >
                              <Monitor size={18} />
                              <span className="truncate">{d.name}</span>
                              {busy === d.id ? (
                                <LoaderCircle className="spin" size={16} />
                              ) : (
                                <ChevronRight size={16} />
                              )}
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  )}
                  {address && (
                    <button
                      className="cast-option gap-2.5 rounded-choice px-2.5 py-3"
                      disabled={!!busy}
                      onClick={airplay}
                    >
                      <Airplay size={18} />
                      隔空播放<small>AirPlay</small>
                    </button>
                  )}
                  {airIssue && <small className="mx-2 my-1.5">{airIssue}</small>}
                  {(address || !!devices?.length) && (
                    <small className="cast-note mx-2 my-1.5 border-t border-line pt-[11px]">
                      {local
                        ? '选中电视后，可在投屏期间读取当前文件。'
                        : '选中电视后，将发送当前视频的播放地址。'}
                    </small>
                  )}
                </>
              )}
              {error && (
                <p role="alert" className="error mx-2 my-1.5">
                  {error}
                </p>
              )}
            </section>
          </Popover.Content>
        </Popover.Portal>
      </div>
    </Popover.Root>
  )
}
