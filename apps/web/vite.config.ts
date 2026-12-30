import { defineConfig, type Plugin } from 'vite'
import { sharedConfig } from '../vite.shared.ts'

const manifest = JSON.stringify(
  {
    name: 'KuriTV',
    short_name: 'KuriTV',
    description: '栗狐TV · 跨平台聚合影视播放器',
    start_url: '/',
    display: 'standalone',
    background_color: '#0b0d10',
    theme_color: '#0b0d10',
    icons: [{ src: '/mark.svg', sizes: 'any', type: 'image/svg+xml' }],
  },
  null,
  2,
)

function pwaManifest(): Plugin {
  return {
    name: 'kuritv-pwa-manifest',
    configureServer(server) {
      server.middlewares.use('/manifest.webmanifest', (_req, res) => {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8')
        res.end(manifest)
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: manifest })
    },
  }
}

export default defineConfig({
  ...sharedConfig,
  plugins: [...sharedConfig.plugins, pwaManifest()],
  server: {
    proxy: {
      '/api': {
        target: process.env.KURITV_NODE_URL || 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
    },
  },
})
