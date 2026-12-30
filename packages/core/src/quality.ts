export type QualityTierOption = {
  tier: number
  height: number
  heights: number[]
  shortLabel: string
  label: string
}

export function qualityTier(height: number): number {
  if (!Number.isFinite(height) || height <= 0) return 0
  if (height >= 2000) return 2160
  if (height >= 1000) return 1080
  if (height >= 700) return 720
  if (height >= 460) return 480
  return Math.round(height)
}

export function formatQualityShort(height: number): string {
  const rounded = Math.round(height)
  if (!Number.isFinite(rounded) || rounded <= 0) return ''
  if (rounded >= 2000) return '4K'
  if (rounded >= 1000) return '1080P'
  if (rounded >= 700) return '720P'
  if (rounded >= 460) return '480P'
  return rounded + 'P'
}

export function formatQualityLabel(height: number): string {
  const short = formatQualityShort(height)
  if (!short) return ''
  if (short === '4K') return '4K 超清'
  if (short === '1080P') return '1080P 蓝光'
  if (short === '720P') return '720P 高清'
  if (short === '480P') return '480P 标清'
  return height <= 360 ? short + ' 流畅' : short
}

export function parseQualityHeight(text: string): number | undefined {
  const normalized = text.normalize('NFKC').trim()
  const match = normalized.match(/(?:^|\D)(?:(\d{3,4})\s*[pi](?:\d{2,3})?(?![a-z\d])|([48])\s*k(?![a-z\d]))/i)
  if (!match) return undefined
  if (match[2]) return match[2] === '8' ? 4320 : 2160
  const value = Number(match[1])
  return value > 0 ? value : undefined
}

export function matchQualityHeight(heights: readonly number[], target: number): number | undefined {
  if (!target || !heights.length) return undefined
  if (heights.includes(target)) return target
  const targetTier = qualityTier(target)
  if (!targetTier) return undefined
  let best = 0
  for (const height of heights) {
    if (qualityTier(height) === targetTier && height > best) best = height
  }
  return best || undefined
}

export function groupQualityTiers(heights: readonly number[]): QualityTierOption[] {
  const groups = new Map<number, number[]>()
  for (const raw of heights) {
    if (!Number.isFinite(raw) || raw <= 0) continue
    const tier = qualityTier(raw)
    if (!tier) continue
    const list = groups.get(tier)
    if (list) {
      if (!list.includes(raw)) list.push(raw)
    } else {
      groups.set(tier, [raw])
    }
  }
  return [...groups.entries()]
    .sort(([a], [b]) => b - a)
    .map(([tier, list]) => {
      list.sort((a, b) => b - a)
      return {
        tier,
        height: list[0],
        heights: list,
        shortLabel: formatQualityShort(tier),
        label: formatQualityLabel(tier),
      }
    })
}
