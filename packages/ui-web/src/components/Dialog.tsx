import { useEffect, useRef, type ReactNode } from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useReducedMotion } from 'motion/react'
import * as motion from 'motion/react-m'
import { X } from 'lucide-react'
import { cn } from '../lib/cn'
import { appleSpring, instantTransition } from '../lib/motion'
import { Icon } from './Icon'

export function Dialog({
  title,
  onClose,
  children,
  wide = false,
  dismissible = true,
  onEscape,
}: {
  title: string
  onClose?: () => void
  children: ReactNode
  wide?: boolean
  dismissible?: boolean
  onEscape?: () => void
}) {
  const reducedMotion = useReducedMotion()
  const ref = useRef<HTMLDialogElement>(null)
  const previousFocus = useRef<HTMLElement | null>(undefined)
  if (previousFocus.current === undefined) {
    previousFocus.current =
      typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
  }
  const close = dismissible ? onClose : undefined

  const restoreFocus = () => {
    const target = previousFocus.current
    if (!target || !target.isConnected || target.closest('[inert]')) return
    previousFocus.current = null
    target.focus({ preventScroll: true })
  }

  // Preserve native <dialog>.showModal() focus-return semantics when callers unmount on close.
  useEffect(() => restoreFocus, [])

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={(open) => {
        if (!open) close?.()
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay asChild>
          <motion.div
            className="fixed inset-0 z-40 bg-black/60 backdrop-blur-[5px]"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            transition={{ duration: 0.16, ease: 'easeOut' }}
          />
        </DialogPrimitive.Overlay>
        <DialogPrimitive.Content
          asChild
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            event.preventDefault()
            const el = ref.current
            if (!el) return
            const initialFocus =
              el.querySelector<HTMLElement>('[data-autofocus]:enabled, input[autofocus]:enabled') ??
              el.querySelector<HTMLElement>('input[type=url]:enabled, input[type=password]:enabled') ??
              el.querySelector<HTMLElement>('input:enabled:not([type=hidden])') ??
              el.querySelector<HTMLElement>('h2')
            initialFocus?.focus({ preventScroll: true })
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault()
            restoreFocus()
          }}
          onEscapeKeyDown={(event) => {
            if (!dismissible || onEscape) event.preventDefault()
            if (dismissible) onEscape?.()
          }}
          onPointerDownOutside={(event) => {
            if (!dismissible) event.preventDefault()
          }}
          onInteractOutside={(event) => {
            if (!dismissible) event.preventDefault()
          }}
        >
          <motion.dialog
            open
            ref={ref}
            className={cn('fixed inset-0 z-50 m-auto h-fit', wide && 'wide')}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 12, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            transition={reducedMotion ? instantTransition : appleSpring.dialog}
          >
            <div className="dialog-body">
              <div className={cn('section-head', wide && 'items-start')}>
                <DialogPrimitive.Title asChild>
                  <h2 tabIndex={-1} className={cn('m-0 outline-none', !wide && 'text-[19px]')}>
                    {title}
                  </h2>
                </DialogPrimitive.Title>
                {close && (
                  <DialogPrimitive.Close asChild>
                    <Icon label="关闭" icon={X} />
                  </DialogPrimitive.Close>
                )}
              </div>
              {children}
            </div>
          </motion.dialog>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}

export function ConfirmDialog({
  title,
  confirmLabel,
  onCancel,
  onConfirm,
  children,
}: {
  title: string
  confirmLabel: string
  onCancel: () => void
  onConfirm: () => void
  children: ReactNode
}) {
  return (
    <Dialog title={title} onClose={onCancel}>
      {children}
      <div className="row end">
        <button type="button" className="secondary" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="danger" onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    </Dialog>
  )
}
