export function clock(n: number) {
  if (!Number.isFinite(n) || n < 0) return '00:00'
  const two = (s: number) => String(Math.floor(s)).padStart(2, '0')
  return (n >= 3600 ? Math.floor(n / 3600) + ':' : '') + two((n / 60) % 60) + ':' + two(n % 60)
}

export function bytes(n: number) {
  const safe = Number.isFinite(n) && n > 0 ? n : 0
  if (safe < 1024) return Math.round(safe) + ' B'
  if (safe < 1048576) return (safe / 1024).toFixed(1) + ' KB'
  if (safe < 1073741824) return (safe / 1048576).toFixed(1) + ' MB'
  return (safe / 1073741824).toFixed(2) + ' GB'
}

export function readable(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}
