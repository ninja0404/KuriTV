import type { ComponentPropsWithRef } from 'react'
import type { LucideIcon } from 'lucide-react'
import { cn } from '../lib/cn'

export function Icon({
  icon: Glyph,
  label,
  active,
  caption,
  shortcut,
  tooltip = true,
  size = 20,
  className,
  onClick,
  children,
  ...props
}: {
  icon: LucideIcon
  label: string
  active?: boolean
  caption?: string
  shortcut?: string
  tooltip?: boolean
  size?: number
} & ComponentPropsWithRef<'button'>) {
  const tip = shortcut ? label + '   ' + shortcut : label
  return (
    <button
      type="button"
      {...props}
      data-tip={tooltip ? tip : undefined}
      onClick={(e) => {
        if (e.detail > 0) e.currentTarget.blur()
        onClick?.(e)
      }}
      aria-label={label}
      className={cn('icon', caption && 'labeled', active && 'on', className)}
    >
      <Glyph size={size} />
      {caption && <span>{caption}</span>}
      {children}
    </button>
  )
}
