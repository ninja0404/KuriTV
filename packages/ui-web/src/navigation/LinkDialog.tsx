import { useState } from 'react'
import { external } from '@kuritv/core'
import { Dialog } from '../components'
import type { Browse } from '../films'

export function LinkDialog({
  address,
  close,
  watch,
}: {
  address: string
  close: () => void
  watch: Browse['watch']
}) {
  const [link, setLink] = useState(address)
  const [linkError, setLinkError] = useState('')
  return (
    <Dialog title="打开链接" onClose={close}>
      <form
        className="stack grid gap-3.5"
        noValidate
        onSubmit={(e) => {
          e.preventDefault()
          try {
            const url = new URL(link.trim())
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw Error()
            const title = decodeURIComponent(url.pathname.split('/').at(-1) || url.hostname)
            watch([external(title, [{ name: '正片', url: url.href }], 'link')])
          } catch {
            setLinkError('请输入有效且不带登录信息的 HTTP(S) 地址')
          }
        }}
      >
        <input
          type="url"
          spellCheck={false}
          autoCapitalize="off"
          aria-invalid={!!linkError}
          required
          placeholder="MP4、M3U8 或 WebM 直链"
          aria-label="视频链接"
          value={link}
          onChange={(e) => {
            setLink(e.target.value)
            setLinkError('')
          }}
        />
        {linkError && (
          <span role="alert" className="error">
            {linkError}
          </span>
        )}
        <button className="primary">播放</button>
      </form>
    </Dialog>
  )
}
