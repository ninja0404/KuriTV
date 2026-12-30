import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { ChevronDown, ChevronsUpDown } from 'lucide-react'
import { SelectionMark } from './SelectionMark'
import { cn } from '../lib/cn'

export type SelectOption<T extends string | number = string> = {
  value: T
  label: string
  disabled?: boolean
}

export type SelectProps<T extends string | number = string> = {
  id?: string
  value: T
  options: readonly SelectOption<T>[]
  onChange: (value: T) => void
  ariaLabel: string
  disabled?: boolean
  active?: boolean
  variant?: 'inline' | 'filter'
  align?: 'start' | 'end'
  className?: string
  contentClassName?: string
}

export function Select<T extends string | number = string>({
  id,
  value,
  options,
  onChange,
  ariaLabel,
  disabled = false,
  active = false,
  variant = 'inline',
  align = 'start',
  className,
  contentClassName,
}: SelectProps<T>) {
  const [highlight, setHighlight] = useState<'pointer' | 'keyboard' | null>(null)
  const filter = variant === 'filter'
  const Indicator = filter ? ChevronDown : ChevronsUpDown
  const baseId = useId()
  const listboxId = `${baseId}-listbox`
  const [open, setOpen] = useState(false)
  const selectedIndex = options.findIndex((option) => option.value === value)
  const [activeIndex, setActiveIndex] = useState(() => (selectedIndex >= 0 ? selectedIndex : 0))

  const triggerRef = useRef<HTMLButtonElement>(null)
  const listboxRef = useRef<HTMLDivElement>(null)
  const activeOptionRef = useRef<HTMLDivElement>(null)
  const returnFocusRef = useRef(true)
  const scrollIntoViewRef = useRef(false)

  const selectedOption = selectedIndex >= 0 ? options[selectedIndex] : options[0]

  function findFirstEnabled() {
    return options.findIndex((option) => !option.disabled)
  }

  function findLastEnabled() {
    for (let i = options.length - 1; i >= 0; i--) {
      if (!options[i].disabled) return i
    }
    return -1
  }

  function findNextEnabled(from: number, step: 1 | -1) {
    let next = from + step
    while (next >= 0 && next < options.length) {
      if (!options[next].disabled) return next
      next += step
    }
    return from
  }

  function openWithIndex(targetIndex: number, keyboard = true) {
    if (disabled || !options.length) return
    const fallback =
      selectedIndex >= 0 && !options[selectedIndex]?.disabled ? selectedIndex : findFirstEnabled()
    const resolved =
      targetIndex >= 0 && targetIndex < options.length && !options[targetIndex]?.disabled
        ? targetIndex
        : fallback
    returnFocusRef.current = true
    scrollIntoViewRef.current = true
    setHighlight(keyboard ? 'keyboard' : null)
    setActiveIndex(resolved)
    setOpen(true)
  }

  function closeWithFocus(returnFocus: boolean) {
    returnFocusRef.current = returnFocus
    setOpen(false)
  }

  function commit(index: number) {
    const option = options[index]
    if (!option || option.disabled) return
    if (option.value !== value) onChange(option.value)
    closeWithFocus(true)
  }

  const revealActive = useCallback(() => {
    activeOptionRef.current?.scrollIntoView({ block: 'nearest' })
  }, [])

  const attachListbox = useCallback(
    (list: HTMLDivElement | null) => {
      listboxRef.current = list
      if (!list) return
      const observer = new ResizeObserver(revealActive)
      observer.observe(list)
      return () => {
        observer.disconnect()
        listboxRef.current = null
      }
    },
    [revealActive],
  )

  useLayoutEffect(() => {
    if (!open || !scrollIntoViewRef.current) return
    revealActive()
    scrollIntoViewRef.current = false
  }, [open, activeIndex, revealActive])

  const activeOptionId = open && activeIndex >= 0 ? `${baseId}-option-${activeIndex}` : undefined

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          openWithIndex(selectedIndex, false)
        } else {
          setOpen(false)
        }
      }}
    >
      <Popover.Trigger asChild>
        <button
          ref={triggerRef}
          id={id}
          type="button"
          role="combobox"
          disabled={disabled}
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={listboxId}
          aria-activedescendant={activeOptionId}
          className={cn('select-trigger', filter && 'compact', active && 'filtered', className)}
          onKeyDown={(e) => {
            if (disabled) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              openWithIndex(selectedIndex)
            } else if (e.key === 'Home') {
              e.preventDefault()
              openWithIndex(findFirstEnabled())
            } else if (e.key === 'End') {
              e.preventDefault()
              openWithIndex(findLastEnabled())
            }
          }}
        >
          <span className="truncate">{selectedOption?.label ?? ''}</span>
          <Indicator size={filter ? 15 : 16} aria-hidden />
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          asChild
          align={align}
          sideOffset={filter ? 6 : 12}
          collisionPadding={10}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            listboxRef.current?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault()
            if (returnFocusRef.current) triggerRef.current?.focus({ preventScroll: true })
            returnFocusRef.current = true
          }}
          onEscapeKeyDown={(e) => {
            e.preventDefault()
            closeWithFocus(true)
          }}
          onPointerDownOutside={(event) => {
            const target = event.target
            if (target instanceof Node && triggerRef.current?.closest('label')?.contains(target)) {
              event.preventDefault()
              return
            }
            returnFocusRef.current = false
          }}
          onFocusOutside={() => {
            returnFocusRef.current = false
          }}
        >
          <div className={cn('kuri-select-content', filter && 'compact', contentClassName)}>
            <div
              ref={attachListbox}
              id={listboxId}
              role="listbox"
              aria-label={ariaLabel}
              aria-activedescendant={activeOptionId}
              tabIndex={-1}
              className="kuri-select-list"
              onPointerLeave={() => {
                if (highlight !== 'pointer') return
                setHighlight(null)
                setActiveIndex(selectedIndex)
              }}
              onKeyDown={(e) => {
                setHighlight('keyboard')
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  scrollIntoViewRef.current = true
                  setActiveIndex((prev) => findNextEnabled(prev < 0 ? -1 : prev, 1))
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault()
                  scrollIntoViewRef.current = true
                  setActiveIndex((prev) => findNextEnabled(prev < 0 ? options.length : prev, -1))
                } else if (e.key === 'Home') {
                  e.preventDefault()
                  scrollIntoViewRef.current = true
                  setActiveIndex(findFirstEnabled())
                } else if (e.key === 'End') {
                  e.preventDefault()
                  scrollIntoViewRef.current = true
                  setActiveIndex(findLastEnabled())
                } else if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  commit(activeIndex)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  closeWithFocus(true)
                } else if (e.key === 'Tab') {
                  closeWithFocus(false)
                  triggerRef.current?.focus({ preventScroll: true })
                }
              }}
            >
              {options.map((option, index) => {
                const selected = option.value === value
                const highlighted = index === activeIndex
                return (
                  <div
                    key={String(option.value)}
                    id={`${baseId}-option-${index}`}
                    ref={highlighted ? activeOptionRef : undefined}
                    role="option"
                    aria-selected={selected}
                    aria-disabled={option.disabled || undefined}
                    className="menu-item"
                    data-highlighted={highlighted ? (highlight ?? undefined) : undefined}
                    onPointerMove={(event) => {
                      if (option.disabled || event.pointerType === 'touch') return
                      scrollIntoViewRef.current = false
                      setHighlight('pointer')
                      setActiveIndex(index)
                    }}
                    onMouseDown={(e) => {
                      e.preventDefault()
                    }}
                    onClick={() => commit(index)}
                  >
                    <span className="truncate">{option.label}</span>
                    <SelectionMark selected={selected} />
                  </div>
                )
              })}
            </div>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  )
}
