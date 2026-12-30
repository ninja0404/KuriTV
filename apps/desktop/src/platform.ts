import { invoke, isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { localMediaUrl } from '@kuritv/core'
import type {
  CastDevice,
  ClearCacheResult,
  PlatformAdapter,
  StorageUsage,
  UpdateSnapshot,
} from '@kuritv/core'
import { createMemoryNavigation } from '@kuritv/ui-web/router'
import { version as appVersion } from '../package.json'

function hasTauriEventBridge(): boolean {
  const internals = (
    globalThis as {
      __TAURI_INTERNALS__?: { transformCallback?: unknown }
      __TAURI_EVENT_PLUGIN_INTERNALS__?: { unregisterListener?: unknown }
    }
  ).__TAURI_INTERNALS__
  return typeof internals?.transformCallback === 'function'
}

export function createDesktopPlatform(): PlatformAdapter {
  const nativeWindow = isTauri() ? getCurrentWindow() : null
  return {
    id: 'desktop',
    appVersion,
    navigation: createMemoryNavigation(),
    async connect() {
      const endpoint = await invoke<string>('endpoint')
      if (!/^http:\/\/127\.0\.0\.1:\d+\/[\da-f]{32}$/.test(endpoint)) {
        throw Error('本机媒体服务启动失败')
      }
      return endpoint
    },
    async chooseLocalFiles() {
      const files = await invoke<[string, string][]>('choose_files')
      return files.map(([id, name]) => ({ name, url: localMediaUrl(id, name) }))
    },
    async saveScreenshot(png: Blob) {
      return invoke<boolean>('save_frame', await png.arrayBuffer())
    },
    downloads: { openFolder: () => invoke<void>('open_folder') },
    storage: {
      usage: () => invoke<StorageUsage>('storage_usage'),
      clearCache: () => invoke<ClearCacheResult>('clear_cache'),
    },
    updater: {
      getState: () => invoke<UpdateSnapshot>('updater_state'),
      async subscribe(cb) {
        if (!hasTauriEventBridge()) return () => {}
        return listen<UpdateSnapshot>('updater:state', (event) => cb(event.payload))
      },
      check: (options) =>
        invoke<UpdateSnapshot>('updater_check', { silent: options?.silent ?? false }),
      download: () => invoke<UpdateSnapshot>('updater_download'),
      installAndRelaunch: () => invoke<void>('updater_install'),
      openReleasePage: () => invoke<void>('updater_open_releases'),
    },
    compat: {
      start: (id, token) => invoke<string>('compat_start', { id, token }),
      stop: (token) => invoke<void>('compat_stop', { token }),
    },
    cast: {
      devices: () => invoke<CastDevice[]>('cast_devices'),
      start: (id, url, title) => invoke<void>('cast_start', { id, url, title }),
      control: (action) => invoke<void>('cast_control', { action }),
      airplayAddress: (url) => invoke<string>('airplay_address', { url }),
    },
    floatingPlayer: nativeWindow
      ? {
          size: (ratio, resize) => invoke('picture_size', { ratio, resize }),
          drag: (offset) => invoke('picture_drag', { offset }),
          close: (restore) => invoke('picture_close', { restore }),
          onClose: (cb) => listen('picture:closed', cb),
        }
      : undefined,
    window: nativeWindow
      ? {
          isFullscreen: () => nativeWindow.isFullscreen(),
          async focusContent() {
            if (await nativeWindow.isFocused()) await getCurrentWebview().setFocus()
          },
          setFullscreen: (on) => nativeWindow.setFullscreen(on),
          isAlwaysOnTop: () => nativeWindow.isAlwaysOnTop(),
          setAlwaysOnTop: (on) => nativeWindow.setAlwaysOnTop(on),
          onResized: (cb) => nativeWindow.onResized(cb),
        }
      : undefined,
  }
}
