import type { Transition } from 'motion/react'

export const appleSpring = {
  switchThumb: { type: 'spring', stiffness: 560, damping: 28, mass: 0.85 } as const satisfies Transition,
  switchSquish: { type: 'spring', stiffness: 620, damping: 28, mass: 0.68 } as const satisfies Transition,
  dialog: { type: 'spring', stiffness: 440, damping: 32, mass: 0.88 } as const satisfies Transition,
  popover: { type: 'spring', stiffness: 520, damping: 32, mass: 0.82 } as const satisfies Transition,
  toast: { type: 'spring', stiffness: 480, damping: 30, mass: 0.84 } as const satisfies Transition,
  list: { type: 'spring', stiffness: 460, damping: 34, mass: 0.88 } as const satisfies Transition,
  pill: { type: 'spring', stiffness: 500, damping: 32, mass: 0.85 } as const satisfies Transition,
}

export const kuriEase = [0.2, 0.78, 0.18, 1] as const

export const instantTransition: Transition = { duration: 0 }

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
  )
}

export function rubberband(overshoot: number, dimension: number, constant = 0.55) {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot))
}
