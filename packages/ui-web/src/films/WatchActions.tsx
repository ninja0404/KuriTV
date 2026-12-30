import type { Ref } from 'react'
import { Download, Heart, Play } from 'lucide-react'
import { cn } from '../lib/cn'

type WatchActionsProps = {
  resume: boolean
  liked: boolean
  onWatch: () => void
  onFavorite: () => void
  onDownload?: () => void
  downloadRef?: Ref<HTMLButtonElement>
  prominent?: boolean
}

export function WatchActions(props: WatchActionsProps | { skeleton: true }) {
  const actions = 'skeleton' in props ? undefined : props
  const prominent = !actions || actions.prominent
  return (
    <div className={cn('row watch-actions', prominent ? 'hero-actions' : 'flex-wrap')} inert={!actions}>
      <button className={cn('primary font-bold', !prominent && 'small')} onClick={actions?.onWatch}>
        <Play size={prominent ? 19 : 15} fill="currentColor" />
        {actions?.resume ? '继续观看' : '立即播放'}
      </button>
      <button
        className={cn('secondary', !prominent && 'min-w-[94px] px-3')}
        aria-pressed={actions?.liked}
        onClick={actions?.onFavorite}
      >
        <Heart size={prominent ? 19 : 16} />
        {actions?.liked ? '已收藏' : '收藏'}
      </button>
      {actions?.onDownload && (
        <button ref={actions.downloadRef} className="secondary" onClick={actions.onDownload}>
          <Download size={16} />
          下载
        </button>
      )}
    </div>
  )
}
