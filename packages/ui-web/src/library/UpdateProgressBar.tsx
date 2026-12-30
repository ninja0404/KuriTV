import { bytes, type UpdateProgress } from '@kuritv/core'

export function updateProgressMetrics(progress?: UpdateProgress | null) {
  const downloaded = progress?.downloadedBytes ?? 0
  const total = progress?.totalBytes ?? null
  const percent = total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : null
  return { downloaded, total, percent }
}

export function UpdateProgressBar({
  progress,
  variant = 'inline',
}: {
  progress?: UpdateProgress | null
  variant?: 'inline' | 'dialog'
}) {
  const { downloaded, total, percent } = updateProgressMetrics(progress)
  const sizeText = total ? `${bytes(downloaded)} / ${bytes(total)}` : `已下载 ${bytes(downloaded)}`
  const bar = (
    <div
      className="h-2 w-full overflow-hidden rounded-full bg-white/[0.08]"
      role="progressbar"
      aria-label="更新下载进度"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent ?? undefined}
    >
      <div
        className="h-full rounded-full bg-accent transition-[width] duration-200"
        style={{ width: percent !== null ? `${Math.max(percent, 2)}%` : '35%' }}
      />
    </div>
  )

  if (variant === 'dialog') {
    return (
      <div className="flex flex-col gap-2" role="status" aria-live="polite">
        <div className="flex items-baseline justify-between gap-3 text-[13px] tabular-nums">
          <span className="text-[#dedee4]">正在下载并校验安装包…</span>
          <span className="font-medium text-accent">
            {percent !== null ? `${percent}%` : bytes(downloaded)}
          </span>
        </div>
        {bar}
        <div className="flex items-center justify-between gap-3 text-[12px] text-muted tabular-nums">
          <span>{sizeText}</span>
          <span>下载后自动验证数字签名</span>
        </div>
      </div>
    )
  }

  return (
    <div className="mt-3.5" role="status" aria-live="polite">
      {bar}
      <div className="mt-1.5 flex items-center justify-between gap-3 text-[12.5px] text-muted tabular-nums">
        <span>{sizeText}</span>
        <span>{percent !== null ? `${percent}%` : '下载中…'}</span>
      </div>
    </div>
  )
}
