export function asVtt(raw: string): string {
  const text = raw
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .trim()
  if (!/\d\d:\d\d[.,]\d{3}\s*-->\s*/.test(text)) throw Error('没有识别到有效字幕时间轴')
  if (text.startsWith('WEBVTT')) return text
  return 'WEBVTT\n\n' + text.replace(/(\d\d:\d\d:\d\d),(\d{3})/g, '$1.$2')
}
