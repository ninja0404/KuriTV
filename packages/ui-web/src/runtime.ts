import { createContext, useContext } from 'react'
import type { Client } from '@kuritv/core'

export const isMac = typeof navigator !== 'undefined' && !!navigator.platform?.includes('Mac')
export const RuntimeContext = createContext<Client | null>(null)

export function useRuntime() {
  const client = useContext(RuntimeContext)
  if (!client) throw Error('缺少 KuriTV 客户端上下文')
  return client
}

export function isDesktopBack(event: KeyboardEvent) {
  if (event.shiftKey || event.ctrlKey || event.repeat) return false
  if (
    event.target instanceof HTMLElement &&
    (event.target.isContentEditable || event.target.matches('input:not([type=range]), textarea, select'))
  )
    return false
  return isMac
    ? event.metaKey && !event.altKey && event.code === 'BracketLeft'
    : event.altKey && !event.metaKey && event.key === 'ArrowLeft'
}
