import { moveButtonFocus } from './moveButtonFocus'
import { cn } from '../lib/cn'
import { useSelectionIndicator } from './useSelectionIndicator'

export function Choices<T extends string | number>({
  label,
  items,
  value,
  onChoose,
  disabled,
  variant,
}: {
  label: string
  items: readonly (readonly [T, string])[]
  value: T
  onChoose: (value: T, keyboard: boolean) => void
  disabled?: boolean
  variant: 'rates' | 'ranges' | 'formats' | 'binary' | 'quality' | 'facets'
}) {
  const ref = useSelectionIndicator<HTMLDivElement>(value, variant !== 'facets')
  return (
    <div
      ref={ref}
      role="group"
      aria-label={label}
      className={cn(variant === 'facets' ? 'facets' : ['choice-group', variant])}
      onKeyDown={moveButtonFocus}
    >
      {items.map(([id, text]) => (
        <button
          type="button"
          key={id}
          disabled={disabled}
          aria-pressed={value === id}
          tabIndex={value === id ? 0 : -1}
          onClick={(e) => {
            if (e.detail > 0) e.currentTarget.blur()
            onChoose(id, e.detail === 0)
          }}
        >
          {text}
        </button>
      ))}
    </div>
  )
}
