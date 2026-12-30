import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

export function Empty({ icon: Icon, children }: { icon: LucideIcon; children: ReactNode }) {
  return (
    <div className="empty flex min-h-[38vh] flex-col items-center justify-center gap-3.5 p-10 text-[15px] text-muted">
      <Icon size={42} strokeWidth={1.3} className="opacity-70" />
      {children}
    </div>
  )
}
