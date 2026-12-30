import { cn } from '../lib/cn'

export function CatalogSkeleton({ shelf = false, live = false }: { shelf?: boolean; live?: boolean }) {
  return (
    <div className={cn('skeleton', live && 'live')} aria-hidden="true">
      {Array.from({ length: shelf ? 1 : live ? 5 : 2 }, (_, row) => (
        <div key={row} className={cn('card-grid', live && 'live')}>
          {Array.from({ length: 7 }, (_, column) => (
            <div key={column} className={live ? 'face' : undefined}>
              {!live && <div className="cover" />}
              <div className="skeleton-title text-[16px] max-[590px]:text-[15px]" />
              <div className="skeleton-meta text-[13px]" />
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}
