import { ArrowRight, Download, ExternalLink, LoaderCircle, RefreshCw, RotateCw } from 'lucide-react'
import type { UpdateSnapshot } from '@kuritv/core'
import { Dialog } from '../components'
import { UpdateProgressBar } from './UpdateProgressBar'

function formatReleaseDate(value?: string): string | null {
  if (!value) return null
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return null
  return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`
}

function parseReleaseNotes(notes?: string): { type: 'heading' | 'item' | 'paragraph'; text: string }[] {
  if (!notes) return []
  const lines = notes
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.map((line) => {
    if (/^#{1,6}\s+/.test(line)) {
      return { type: 'heading', text: line.replace(/^#{1,6}\s+/, '') }
    }
    if (/^[-*•]\s+/.test(line)) {
      return { type: 'item', text: line.replace(/^[-*•]\s+/, '') }
    }
    return { type: 'paragraph', text: line }
  })
}

export function UpdateDialog({
  state,
  busyDownloads,
  installing,
  onClose,
  onDownload,
  onInstall,
  onRetryCheck,
  onSkip,
  onOpenReleases,
}: {
  state: UpdateSnapshot
  busyDownloads: number
  installing: boolean
  onClose: () => void
  onDownload: () => void
  onInstall: () => void
  onRetryCheck: () => void
  onSkip: (version: string) => void
  onOpenReleases: () => void
}) {
  const { phase, release, progress, error, currentVersion } = state
  const dateText = formatReleaseDate(release?.pubDate)
  const noteBlocks = parseReleaseNotes(release?.notes)

  const title =
    phase === 'ready'
      ? '更新已就绪'
      : phase === 'downloading'
        ? '正在下载更新'
        : phase === 'error'
          ? '应用更新'
          : '发现新版本'

  return (
    <Dialog title={title} onClose={installing ? undefined : onClose} dismissible={!installing}>
      <div className="flex flex-col gap-4">
        {release && (
          <div className="flex items-center gap-3.5 rounded-action border border-white/[0.08] bg-white/[0.03] px-3.5 py-3">
            <img src="/mark.svg" alt="" className="size-10 shrink-0 object-contain" draggable={false} />
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-white tabular-nums">
                <span>KuriTV</span>
                <span className="inline-flex items-center gap-1.5 text-[13.5px] font-medium text-muted">
                  <span>v{currentVersion}</span>
                  <ArrowRight size={13} aria-hidden className="text-accent" />
                  <span className="font-semibold text-accent">v{release.version}</span>
                </span>
              </div>
              {dateText && <div className="mt-0.5 text-[12.5px] text-muted">发布于 {dateText}</div>}
            </div>
          </div>
        )}

        {release && (
          <div className="max-h-[220px] overflow-y-auto rounded-action border border-white/[0.07] bg-base/60 px-3.5 py-3 text-[13.5px] leading-relaxed text-[#dedee4]">
            {noteBlocks.length > 0 ? (
              <div className="flex flex-col gap-1.5">
                {noteBlocks.map((block, index) =>
                  block.type === 'heading' ? (
                    <div key={index} className="pt-1 font-semibold text-white first:pt-0">
                      {block.text}
                    </div>
                  ) : block.type === 'item' ? (
                    <div key={index} className="flex items-start gap-2">
                      <span aria-hidden className="mt-2 size-1 shrink-0 rounded-full bg-accent" />
                      <span className="min-w-0 flex-1">{block.text}</span>
                    </div>
                  ) : (
                    <p key={index} className="m-0">
                      {block.text}
                    </p>
                  ),
                )}
              </div>
            ) : (
              <p className="m-0 text-muted">包含功能改进与稳定性修复，推荐升级至最新版本。</p>
            )}
          </div>
        )}

        {phase === 'downloading' && <UpdateProgressBar progress={progress} variant="dialog" />}

        {phase === 'ready' && (
          <div className="flex flex-col gap-1.5 text-[13px] leading-relaxed text-[#dedee4]">
            <p className="m-0">新版本已完成下载并通过数字签名校验，重启后将自动覆盖安装。</p>
            {busyDownloads > 0 && (
              <p className="m-0 text-accent">
                当前有 {busyDownloads} 个离线下载正在进行，重启后将暂停，下次启动后可继续。
              </p>
            )}
          </div>
        )}

        {phase === 'error' && error && (
          <p className="error m-0 leading-relaxed" role="alert">
            {error}
          </p>
        )}

        <div className="mt-1 flex flex-wrap items-center justify-between gap-2.5">
          <div>
            {phase === 'available' && release && (
              <button type="button" className="text-button" onClick={() => onSkip(release.version)}>
                跳过此版本
              </button>
            )}
            {phase === 'error' && (
              <button type="button" className="secondary" onClick={onOpenReleases}>
                <ExternalLink size={15} aria-hidden />
                前往发布页
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            {phase === 'available' && (
              <>
                <button type="button" className="secondary" onClick={onClose}>
                  稍后
                </button>
                <button type="button" className="primary small" onClick={onDownload}>
                  <Download size={15} aria-hidden />
                  下载更新
                </button>
              </>
            )}
            {phase === 'downloading' && (
              <button type="button" className="secondary" onClick={onClose}>
                后台下载
              </button>
            )}
            {phase === 'ready' && (
              <>
                <button type="button" className="secondary" disabled={installing} onClick={onClose}>
                  稍后重启
                </button>
                <button type="button" className="primary small" disabled={installing} onClick={onInstall}>
                  {installing ? (
                    <LoaderCircle size={15} className="spin" aria-hidden />
                  ) : (
                    <RotateCw size={15} aria-hidden />
                  )}
                  {installing ? '正在安装…' : '立即重启并更新'}
                </button>
              </>
            )}
            {phase === 'error' && (
              <>
                <button type="button" className="secondary" onClick={onClose}>
                  关闭
                </button>
                <button
                  type="button"
                  className="primary small"
                  onClick={release ? onDownload : onRetryCheck}
                >
                  <RefreshCw size={15} aria-hidden />
                  重试
                </button>
              </>
            )}
          </div>
        </div>
      </div>
    </Dialog>
  )
}
