import { useLayoutEffect, useRef, useState } from 'react'
import { cn } from '../lib/cn'

export function CatalogSkeleton({ shelf = false, live = false }: { shelf?: boolean; live?: boolean }) {
  const grid = useRef<HTMLDivElement>(null)
  const [columns, setColumns] = useState(0)
  const rows = shelf ? 1 : live ? 5 : 2

  useLayoutEffect(() => {
    const element = grid.current!
    const measure = () => {
      const style = getComputedStyle(element)
      setColumns(
        live ? style.gridTemplateColumns.split(' ').length : Number(style.getPropertyValue('--columns')),
      )
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [live])

  return (
    <div
      ref={grid}
      className={cn(
        'skeleton pointer-events-none',
        shelf ? 'rail overflow-hidden' : 'card-grid',
        live && 'live',
      )}
      aria-hidden
    >
      {Array.from({ length: rows * columns }, (_, index) => (
        <div key={index} className={live ? 'face relative' : undefined}>
          {live ? (
            <span className="skeleton-dot absolute top-[21px] right-[18px] size-[18px]" />
          ) : (
            <div className="cover" />
          )}
          <div className="skeleton-line skeleton-title text-[16px] max-[590px]:text-[15px]" />
          <div className="skeleton-line skeleton-meta text-[13px]">
            {live && <span className="skeleton-dot mr-[7px] size-[13px]" />}
          </div>
        </div>
      ))}
    </div>
  )
}
