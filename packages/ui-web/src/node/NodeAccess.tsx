import { useState, type FormEvent } from 'react'
import { Lock } from 'lucide-react'
import { readable } from '@kuritv/core'
import { Dialog } from '../components'

export function NodeAccess({
  address,
  name,
  login,
  reset,
}: {
  address: string
  name?: string
  login: (password: string) => Promise<void>
  reset?: () => Promise<void>
}) {
  const [password, setPassword] = useState('')
  const [authError, setAuthError] = useState('')
  const [unlocking, setUnlocking] = useState(false)

  async function submit(action: () => Promise<void>) {
    if (unlocking) return
    setUnlocking(true)
    setAuthError('')
    try {
      await action()
    } catch (error) {
      setAuthError(readable(error))
    } finally {
      setUnlocking(false)
    }
  }
  function unlockNode(event: FormEvent) {
    event.preventDefault()
    void submit(() => login(password))
  }
  return (
    <Dialog title="节点访问验证" dismissible={false}>
      <form className="stack grid gap-3.5" onSubmit={unlockNode}>
        <p className="muted [overflow-wrap:anywhere]">
          {name && (
            <>
              {name}
              <br />
            </>
          )}
          {new URL(address, window.location.href).href}
        </p>
        <input
          type="password"
          autoFocus
          required
          placeholder="请输入节点访问密码"
          aria-label="节点访问密码"
          value={password}
          onChange={(e) => {
            setPassword(e.target.value)
            setAuthError('')
          }}
        />
        {authError && (
          <span role="alert" className="error">
            {authError}
          </span>
        )}
        <button className="primary" disabled={unlocking}>
          <Lock size={16} />
          {unlocking ? '验证中…' : '解锁进入'}
        </button>
        {reset && (
          <button type="button" className="secondary" disabled={unlocking} onClick={() => void submit(reset)}>
            恢复默认节点
          </button>
        )}
      </form>
    </Dialog>
  )
}
