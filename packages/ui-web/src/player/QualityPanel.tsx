import { moveButtonFocus, SelectionMark } from '../components'
import { ChevronRight, LoaderCircle } from 'lucide-react'
import {
  formatQualityLabel,
  formatQualityShort,
  groupQualityTiers,
  parseQualityHeight,
  qualityTier,
  type Route,
  type RouteDisplayInfo,
} from '@kuritv/core'
import type { SwapPreparingTarget } from './WaveTransition'

type Props = {
  view: 'quality' | 'lines'
  fixedQuality: boolean
  routes: Route[]
  activeRoute?: Route
  manualIndex?: number
  selectedHeight?: number
  heights: number[]
  displayRoutes: RouteDisplayInfo[]
  activeHeight?: number
  activeLabel: string
  trackLevels: string[]
  trackQuality: number
  hasLines: boolean
  preparing?: SwapPreparingTarget
  onSelectQuality: (height: number, keyboard: boolean) => void
  onSelectFixed: (routeIndex: number, keyboard: boolean) => void
  onSelectTrack: (levelIndex: number, keyboard: boolean) => void
  onSelectLine: (routeIndex: number, keyboard: boolean) => void
  onOpenLines: () => void
  onDismiss: (keyboard: boolean) => void
}

type QualityMenuItem = {
  key: string
  label: string
  sub?: string
  current?: boolean
  selected: boolean
  preparing?: boolean
  onChoose: (keyboard: boolean) => void
}

export const isMeaningfulTrack = (label?: string) => !!label && !/^0\s*kbps$/i.test(label.trim())

function QualityLabel({ text }: { text: string }) {
  const parts = text.match(/^(\d+[PK]) (.+)$/)
  if (!parts) return <span className="block truncate">{text}</span>
  return (
    <span className="flex items-baseline gap-2">
      <span className="quality-resolution">{parts[1]}</span>
      <span className="quality-detail">{parts[2]}</span>
    </span>
  )
}

function QualityList({ label, items }: { label: string; items: QualityMenuItem[] }) {
  return (
    <div role="group" aria-label={label} className="quality-list" onKeyDown={moveButtonFocus}>
      {items.map((item) => (
        <button
          key={item.key}
          type="button"
          className="menu-item quality-option"
          aria-pressed={item.selected}
          tabIndex={item.selected ? 0 : -1}
          onClick={(event) => item.onChoose(event.detail === 0)}
        >
          <span className="min-w-0">
            <QualityLabel text={item.label} />
            {item.sub && <span className="quality-sub">{item.sub}</span>}
          </span>
          {item.preparing ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-xs text-selected-text">
              <LoaderCircle size={13} className="spin" aria-hidden />
              准备中
            </span>
          ) : item.current ? (
            <span className="shrink-0 text-xs text-muted">当前</span>
          ) : (
            <SelectionMark selected={item.selected} />
          )}
        </button>
      ))}
    </div>
  )
}

export function QualityPanel({
  view,
  fixedQuality,
  routes,
  activeRoute,
  manualIndex,
  selectedHeight,
  heights,
  displayRoutes,
  activeHeight,
  activeLabel,
  trackLevels,
  trackQuality,
  hasLines,
  preparing,
  onSelectQuality,
  onSelectFixed,
  onSelectTrack,
  onSelectLine,
  onOpenLines,
  onDismiss,
}: Props) {
  if (view === 'lines') {
    const items: QualityMenuItem[] = [
      {
        key: 'auto',
        label: '自动选择',
        sub: '优先高画质与流畅线路',
        selected: manualIndex === undefined,
        preparing: preparing?.kind === 'lines' && preparing.value === undefined,
        onChoose: (keyboard) => onSelectLine(-1, keyboard),
      },
    ]
    routes.forEach((route, index) => {
      const info = displayRoutes[index]
      items.push({
        key: `line:${index}`,
        label: info.fullLabel,
        selected: manualIndex === index,
        current: manualIndex === undefined && route === activeRoute,
        preparing: preparing?.kind === 'lines' && preparing.value === index,
        onChoose: (keyboard) => onSelectLine(index, keyboard),
      })
    })
    return <QualityList label="切换片源" items={items} />
  }

  const tiers = groupQualityTiers(heights)
  const autoSub = activeLabel ? `当前 ${activeLabel}` : undefined
  const items: QualityMenuItem[] = []
  let singleQualityNote = false

  const meaningfulTracks = trackLevels
    .map((raw, index) => ({ index, raw, height: parseQualityHeight(raw) ?? 0 }))
    .filter((item) => isMeaningfulTrack(item.raw))

  if (fixedQuality) {
    routes.forEach((r, i) => {
      const rawName = r.film.lines[r.line]?.name ?? ''
      const h = r.height ?? parseQualityHeight(rawName)
      const label = h ? formatQualityLabel(h) : rawName || '默认'
      items.push({
        key: `fixed:${i}`,
        label,
        selected: r === activeRoute,
        preparing: preparing?.kind === 'lines' && preparing.value === i,
        onChoose: (keyboard) => onSelectFixed(i, keyboard),
      })
    })
  } else if ((trackQuality < 0 && tiers.length > 1) || !!selectedHeight) {
    items.push({
      key: 'auto',
      label: '自动',
      sub: autoSub,
      selected: selectedHeight === undefined,
      preparing: preparing?.kind === 'quality' && preparing.value === undefined,
      onChoose: (keyboard) => onSelectQuality(-1, keyboard),
    })
    for (const option of tiers) {
      items.push({
        key: `tier:${option.tier}`,
        label: option.label,
        selected: selectedHeight !== undefined && qualityTier(selectedHeight) === option.tier,
        preparing:
          preparing?.kind === 'quality' &&
          preparing.value !== undefined &&
          qualityTier(preparing.value) === option.tier,
        onChoose: (keyboard) => onSelectQuality(option.height, keyboard),
      })
    }
  } else if (meaningfulTracks.length > 1) {
    const tierCounts = new Map<number, number>()
    for (const t of meaningfulTracks) {
      if (!t.height) continue
      const tier = qualityTier(t.height)
      tierCounts.set(tier, (tierCounts.get(tier) ?? 0) + 1)
    }
    const sortedTracks = [...meaningfulTracks].sort((a, b) => b.height - a.height || b.index - a.index)
    items.push({
      key: 'track-auto',
      label: '自动',
      sub: autoSub,
      selected: trackQuality < 0,
      preparing: preparing?.kind === 'track' && preparing.value === -1,
      onChoose: (keyboard) => onSelectTrack(-1, keyboard),
    })
    for (const t of sortedTracks) {
      const tier = t.height ? qualityTier(t.height) : 0
      const label = t.height
        ? (tierCounts.get(tier) ?? 0) > 1
          ? `${formatQualityShort(t.height)} (${t.raw})`
          : formatQualityLabel(t.height)
        : t.raw
      items.push({
        key: `track:${t.index}`,
        label,
        selected: trackQuality === t.index,
        preparing: preparing?.kind === 'track' && preparing.value === t.index,
        onChoose: (keyboard) => onSelectTrack(t.index, keyboard),
      })
    }
  } else {
    const singleHeight = activeHeight || tiers[0]?.height || meaningfulTracks[0]?.height || 0
    if (singleHeight > 0) {
      items.push({
        key: `single:${singleHeight}`,
        label: formatQualityLabel(singleHeight),
        selected: true,
        onChoose: (keyboard) => onDismiss(keyboard),
      })
      singleQualityNote = true
    } else if (meaningfulTracks.length === 1) {
      items.push({
        key: 'single:track',
        label: meaningfulTracks[0].raw,
        selected: true,
        onChoose: (keyboard) => onDismiss(keyboard),
      })
      singleQualityNote = true
    } else {
      items.push({
        key: 'detecting',
        label: '自动',
        sub: '正在识别当前清晰度',
        selected: true,
        onChoose: (keyboard) => onDismiss(keyboard),
      })
    }
  }

  return (
    <>
      <QualityList label="清晰度" items={items} />

      {singleQualityNote && <p className="quality-note">当前影片仅提供此画质</p>}

      {hasLines && (
        <div className="quality-footer">
          <button type="button" className="menu-item quality-source-entry" onClick={onOpenLines}>
            切换片源 ({routes.length})
            <ChevronRight size={15} aria-hidden className="text-muted" />
          </button>
        </div>
      )}
    </>
  )
}
