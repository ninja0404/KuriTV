import JASSUB from 'jassub'
import workerUrl from 'jassub/dist/worker/worker.js?worker&url'
import wasmUrl from 'jassub/dist/wasm/jassub-worker.wasm?url'
import wasmWorkerUrl from 'jassub/dist/wasm/jassub-worker.js?url'
import modernWasmUrl from 'jassub/dist/wasm/jassub-worker-modern.wasm?url'
import modernWasmWorkerUrl from 'jassub/dist/wasm/jassub-worker-modern.js?url'
import defaultFontUrl from 'jassub/dist/default.woff2?url'
import type { AssRendererHandle } from './ass'

function resolveAssetUrl(assetUrl: string): string {
  if (typeof location === 'undefined' || !location.href) return assetUrl
  try {
    return new URL(assetUrl, location.href).href
  } catch {
    return assetUrl
  }
}

export async function mountAssRenderer(video: HTMLVideoElement, content: string): Promise<AssRendererHandle> {
  const instance = new JASSUB({
    video,
    subContent: content,
    workerUrl: resolveAssetUrl(workerUrl),
    wasmUrl: resolveAssetUrl(wasmUrl),
    wasmWorkerUrl: resolveAssetUrl(wasmWorkerUrl),
    modernWasmUrl: resolveAssetUrl(modernWasmUrl),
    modernWasmWorkerUrl: resolveAssetUrl(modernWasmWorkerUrl),
    availableFonts: {
      'liberation sans': resolveAssetUrl(defaultFontUrl),
    },
  })

  try {
    await instance.ready
  } catch (error) {
    void Promise.resolve(instance.destroy()).catch(() => {})
    throw error
  }

  let disposed = false

  return {
    setTrack(nextContent: string) {
      if (disposed) return
      const direct = instance as JASSUB & { setTrack?: (track: string) => unknown }
      if (typeof direct.setTrack === 'function') {
        void Promise.resolve(direct.setTrack(nextContent)).catch(() => {})
        return
      }
      if (instance.renderer) {
        void Promise.resolve(instance.renderer.setTrack(nextContent)).catch(() => {})
        return
      }
      if (instance.ready) {
        void instance.ready
          .then(() => {
            if (!disposed) return instance.renderer?.setTrack(nextContent)
          })
          .catch(() => {})
      }
    },
    setOffset(seconds: number) {
      if (disposed) return
      instance.timeOffset = seconds
      if (instance._lastDemandTime && typeof instance._demandRender === 'function') {
        void instance._demandRender(true).catch(() => {})
      }
    },
    setVisible(visible: boolean) {
      if (disposed) return
      const canvas = instance._canvas ?? (instance as { canvas?: HTMLCanvasElement }).canvas
      if (canvas) {
        canvas.style.display = visible ? '' : 'none'
      }
    },
    dispose() {
      if (disposed) return
      disposed = true
      void Promise.resolve(instance.destroy()).catch(() => {})
    },
  }
}
