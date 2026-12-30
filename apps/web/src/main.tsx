import { createRoot } from 'react-dom/client'
import { readable } from '@kuritv/core'
import { AppShell } from '@kuritv/ui-web'
import { createWebPlatform } from './platform'

const platform = createWebPlatform()

const root = createRoot(document.getElementById('root')!)
platform
  .connect()
  .then((endpoint) => root.render(<AppShell platform={platform} endpoint={endpoint} />))
  .catch((e) => root.render(<div className="empty">KuriTV 无法连接节点服务。{readable(e)}</div>))
