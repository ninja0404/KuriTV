import { useCallback, useEffect, useRef, useState } from 'react'

export type NotifyAction = (() => void) | { label: string; onClick: () => void }
export type Notify = (text: string, action?: NotifyAction) => void

type ToastMessage = {
  text: string
  action?: { label: string; onClick: () => void }
}

function normalizeAction(action?: NotifyAction): ToastMessage['action'] {
  if (!action) return undefined
  if (typeof action === 'function') return { label: '撤销', onClick: action }
  return action
}

export function useNotifications() {
  const [message, setMessage] = useState<ToastMessage>()
  const [offline, setOffline] = useState(!navigator.onLine)
  const timer = useRef(0)
  const notify = useCallback<Notify>((text, action) => {
    const normalized = normalizeAction(action)
    setMessage({ text, action: normalized })
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setMessage(undefined), normalized ? 7000 : 3200)
  }, [])
  useEffect(() => {
    const update = () => setOffline(!navigator.onLine)
    const onError = () => notify('本次更改未保存，请检查本地存储权限和剩余空间')
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    window.addEventListener('storagefailure', onError)
    return () => {
      window.clearTimeout(timer.current)
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
      window.removeEventListener('storagefailure', onError)
    }
  }, [notify])
  function runAction() {
    window.clearTimeout(timer.current)
    const action = message?.action
    setMessage(undefined)
    action?.onClick()
  }
  return { message, offline, notify, runAction }
}
