import { createRoot } from 'react-dom/client'
import { readable } from '@kuritv/core'
import { AppShell } from '@kuritv/ui-web'
import { createDesktopPlatform } from './platform'

const platform = createDesktopPlatform()

document.addEventListener('contextmenu', (event) => {
  const target = event.target instanceof Element ? event.target : null
  if (target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) return
  if (window.getSelection()?.toString().trim()) return
  event.preventDefault()
})

const root = createRoot(document.getElementById('root')!)
platform
  .connect()
  .then((endpoint) => root.render(<AppShell platform={platform} endpoint={endpoint} />))
  .catch((e) => root.render(<div className="empty">KuriTV 无法连接本机播放服务。{readable(e)}</div>))
