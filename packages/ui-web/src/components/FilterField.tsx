import type { ComponentPropsWithRef } from 'react'
import { Search } from 'lucide-react'
import { cn } from '../lib/cn'

type FilterProps = Omit<ComponentPropsWithRef<'input'>, 'onChange' | 'onKeyDown' | 'value'> & {
  value: string
  onChange: (value: string) => void
}

export function FilterField({ className, onChange, ...props }: FilterProps) {
  return (
    <label className="filter-field flex h-9 min-w-0 items-center gap-2 px-3 text-muted">
      <Search size={16} aria-hidden />
      <input
        type="search"
        {...props}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (props.value) onChange('')
          else event.currentTarget.blur()
        }}
        className={cn('w-full min-w-0 p-0 text-[14px] text-white outline-none caret-accent', className)}
      />
    </label>
  )
}
