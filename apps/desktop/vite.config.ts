import { defineConfig } from 'vite'
import { sharedConfig } from '../vite.shared.ts'

export default defineConfig({
  ...sharedConfig,
  server: { watch: { ignored: ['**/src-tauri/**', '**/.work/**'] } },
})
