import { speeds } from '@kuritv/core'
import { Choices } from '../components'

const speedItems = speeds.map((n) => [n, n + '×'] as const)

export function SpeedOptions({
  value,
  onChoose,
  label,
}: {
  value: number
  onChoose: (n: number, keyboard: boolean) => void
  label: string
}) {
  return <Choices variant="rates" label={label} items={speedItems} value={value} onChoose={onChoose} />
}
