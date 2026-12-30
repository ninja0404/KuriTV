import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createAssRenderer as createFromIndex,
  isAssSubtitle as isAssFromIndex,
  supportsAssRenderer as supportsFromIndex,
} from '@kuritv/player-web'
import { createAssRenderer, isAssSubtitle, supportsAssRenderer } from '@kuritv/player-web/ass'

const jassubInstances: Array<{
  opts: Record<string, unknown>
  timeOffset: number
  _canvas: { style: { display: string } }
  _lastDemandTime?: { mediaTime: number; width: number; height: number; expectedDisplayTime: number }
  _demandRender: ReturnType<typeof vi.fn>
  ready: Promise<void>
  renderer: { setTrack: ReturnType<typeof vi.fn> }
  destroy: ReturnType<typeof vi.fn>
}> = []

let nextReadyFactory: () => Promise<void> = () => Promise.resolve()

vi.mock('jassub', () => ({
  default: class MockJASSUB {
    opts: Record<string, unknown>
    timeOffset = 0
    _canvas = { style: { display: '' } }
    _lastDemandTime?: { mediaTime: number; width: number; height: number; expectedDisplayTime: number }
    _demandRender = vi.fn(async () => {})
    renderer = { setTrack: vi.fn(async () => {}) }
    ready: Promise<void>
    destroy = vi.fn(async () => {})

    constructor(opts: Record<string, unknown>) {
      this.opts = opts
      this.ready = nextReadyFactory()
      jassubInstances.push(this)
    }
  },
}))

const sampleAss = `[Script Info]
Title: Sample
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,48

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:04.00,Default,,0,0,0,,Hello ASS`

function stubBrowserSupport(supported: boolean) {
  if (supported) {
    vi.stubGlobal('OffscreenCanvas', class {})
    vi.stubGlobal(
      'HTMLCanvasElement',
      class {
        transferControlToOffscreen() {
          return {}
        }
      },
    )
  } else {
    vi.stubGlobal('OffscreenCanvas', undefined)
    vi.stubGlobal('HTMLCanvasElement', undefined)
  }
}

describe('ASS / SSA 字幕识别与渲染器', () => {
  afterEach(() => {
    jassubInstances.length = 0
    nextReadyFactory = () => Promise.resolve()
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('从包根入口与 /ass 子入口导出一致的 API', () => {
    expect(isAssFromIndex).toBe(isAssSubtitle)
    expect(supportsFromIndex).toBe(supportsAssRenderer)
    expect(createFromIndex).toBe(createAssRenderer)
  })

  it('准确识别 ASS / SSA 字幕并排除 SRT / VTT 与无效文本', () => {
    expect(isAssSubtitle(sampleAss)).toBe(true)
    expect(isAssSubtitle('\uFEFF\r\n[Script Info]\r\nTitle: BOM')).toBe(true)
    expect(isAssSubtitle('[V4 Styles]\nStyle: Default,Arial,20')).toBe(true)
    expect(isAssSubtitle('[V4+ Styles]\nStyle: Default,Arial,20')).toBe(true)
    expect(isAssSubtitle('[Events]\nDialogue: 0,0:00:01.00,0:00:03.00,Default,,0,0,0,,Hi')).toBe(true)

    expect(isAssSubtitle('1\n00:00:01,000 --> 00:00:03,000\nHello SRT')).toBe(false)
    expect(isAssSubtitle('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\n[Script Info]')).toBe(false)
    expect(isAssSubtitle('[Events]\nnot a dialogue')).toBe(false)
    expect(isAssSubtitle('   ')).toBe(false)
  })

  it('正确探测 OffscreenCanvas 与 transferControlToOffscreen 特性', () => {
    stubBrowserSupport(false)
    expect(supportsAssRenderer()).toBe(false)

    vi.stubGlobal('OffscreenCanvas', class {})
    vi.stubGlobal('HTMLCanvasElement', class {})
    expect(supportsAssRenderer()).toBe(false)

    stubBrowserSupport(true)
    expect(supportsAssRenderer()).toBe(true)
  })

  it('浏览器不支持时抛明确中文错误且不实例化 JASSUB', async () => {
    stubBrowserSupport(false)
    const video = {} as HTMLVideoElement
    await expect(createAssRenderer(video, sampleAss)).rejects.toThrow('当前浏览器不支持 ASS 特效字幕渲染')
    expect(jassubInstances).toHaveLength(0)
  })

  it('完整管理 JASSUB 生命周期：显式资源 URL、音画偏移、显隐切换、切轨与幂等释放', async () => {
    stubBrowserSupport(true)
    const video = {} as HTMLVideoElement
    const handle = await createAssRenderer(video, sampleAss)
    expect(jassubInstances).toHaveLength(1)

    const instance = jassubInstances[0]
    expect(instance.opts.video).toBe(video)
    expect(instance.opts.subContent).toBe(sampleAss)
    expect(typeof instance.opts.workerUrl).toBe('string')
    expect(String(instance.opts.workerUrl)).not.toBe('')
    expect(String(instance.opts.wasmUrl)).toContain('jassub-worker')
    expect(String(instance.opts.wasmWorkerUrl)).toContain('jassub-worker')
    expect(String(instance.opts.modernWasmUrl)).toContain('jassub-worker-modern')
    expect(String(instance.opts.modernWasmWorkerUrl)).toContain('jassub-worker-modern')
    expect(String((instance.opts.availableFonts as Record<string, string>)['liberation sans'])).toContain(
      'default.woff2',
    )

    handle.setOffset(1.5)
    expect(instance.timeOffset).toBe(1.5)
    expect(instance._demandRender).not.toHaveBeenCalled()

    instance._lastDemandTime = { mediaTime: 10, width: 1280, height: 720, expectedDisplayTime: 100 }
    handle.setOffset(-0.5)
    expect(instance.timeOffset).toBe(-0.5)
    expect(instance._demandRender).toHaveBeenCalledWith(true)

    handle.setVisible(false)
    expect(instance._canvas.style.display).toBe('none')
    handle.setVisible(true)
    expect(instance._canvas.style.display).toBe('')

    handle.setTrack('[Script Info]\nTitle: Updated')
    expect(instance.renderer.setTrack).toHaveBeenCalledWith('[Script Info]\nTitle: Updated')

    handle.dispose()
    handle.dispose()
    expect(instance.destroy).toHaveBeenCalledOnce()

    handle.setOffset(2)
    handle.setVisible(false)
    handle.setTrack('[Script Info]\nTitle: Ignored')
    expect(instance.timeOffset).toBe(-0.5)
    expect(instance._canvas.style.display).toBe('')
    expect(instance.renderer.setTrack).toHaveBeenCalledOnce()
  })

  it('JASSUB 初始化失败时清理残留实例并向上抛出错误', async () => {
    stubBrowserSupport(true)
    nextReadyFactory = () => Promise.reject(new Error('invalid ass track'))
    const video = {} as HTMLVideoElement
    await expect(createAssRenderer(video, 'broken')).rejects.toThrow('invalid ass track')
    expect(jassubInstances).toHaveLength(1)
    expect(jassubInstances[0].destroy).toHaveBeenCalledOnce()
  })
})
