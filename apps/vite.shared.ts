import type { UserConfig } from 'vite'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'

export const sharedConfig = {
  plugins: [tailwindcss(), react()],
  publicDir: '../../packages/tokens/public',
  clearScreen: false,
  optimizeDeps: { exclude: ['jassub'] },
  worker: { format: 'es' },
  build: {
    target: ['es2021', 'safari15'],
    chunkSizeWarningLimit: 620,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: 'react', test: /[\\/]node_modules[\\/](?:react|react-dom|scheduler)[\\/]/ },
            { name: 'storage', test: /[\\/]node_modules[\\/]dexie[\\/]/ },
          ],
        },
      },
    },
  },
} satisfies UserConfig
