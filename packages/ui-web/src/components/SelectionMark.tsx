import { Check } from 'lucide-react'

export function SelectionMark({ selected }: { selected: boolean }) {
  return (
    <Check size={16} aria-hidden className="selection-mark" visibility={selected ? 'visible' : 'hidden'} />
  )
}
