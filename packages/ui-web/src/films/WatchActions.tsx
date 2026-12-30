import type { Ref } from 'react'
import { Download, Heart, Play } from 'lucide-react'
import { cn } from '../lib/cn'

export function WatchActions({
  resume,
  liked,
  onWatch,
  onFavorite,
  onDownload,
  downloadRef,
  prominent = false,
}: {
  resume: boolean
  liked: boolean
  onWatch: () => void
  onFavorite: () => void
  onDownload?: () => void
  downloadRef?: Ref<HTMLButtonElement>
  prominent?: boolean
}) {
  return (
    <div className={cn('row watch-actions', prominent ? 'hero-actions' : 'flex-wrap')}>
      <button className={cn('primary font-bold', !prominent && 'small')} onClick={onWatch}>
        <Play size={prominent ? 19 : 15} fill="currentColor" />
        {resume ? '继续观看' : '立即播放'}
      </button>
      <button
        className={cn('secondary', !prominent && 'min-w-[94px] px-3')}
        aria-pressed={liked}
        onClick={onFavorite}
      >
        <Heart size={prominent ? 19 : 16} />
        {liked ? '已收藏' : '收藏'}
      </button>
      {onDownload && (
        <button ref={downloadRef} className="secondary" onClick={onDownload}>
          <Download size={16} />
          下载
        </button>
      )}
    </div>
  )
}
