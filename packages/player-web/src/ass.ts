export interface AssRendererHandle {
  setTrack(content: string): void
  setOffset(seconds: number): void
  setVisible(visible: boolean): void
  dispose(): void
}

export function isAssSubtitle(raw: string): boolean {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!text.trim() || /^\s*WEBVTT(?:\s|$)/i.test(text)) return false
  if (/^\s*\[Script Info\]\s*$/im.test(text)) return true
  if (/^\s*\[V4\+? Styles\]\s*$/im.test(text)) return true
  return /^\s*\[Events\]\s*$/im.test(text) && /^\s*Dialogue:/im.test(text)
}

export function supportsAssRenderer(): boolean {
  return (
    typeof OffscreenCanvas !== 'undefined' &&
    typeof HTMLCanvasElement !== 'undefined' &&
    'transferControlToOffscreen' in HTMLCanvasElement.prototype
  )
}

export async function createAssRenderer(
  video: HTMLVideoElement,
  content: string,
): Promise<AssRendererHandle> {
  if (!supportsAssRenderer()) {
    throw new Error('当前浏览器不支持 ASS 特效字幕渲染')
  }
  const { mountAssRenderer } = await import('./assRuntime')
  return mountAssRenderer(video, content)
}
