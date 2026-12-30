export type NodeInfo = {
  name: string
  version: string
  mode: string
  auth_required: boolean
  capabilities: {
    proxy: boolean
    stream_search: boolean
    downloads: boolean
    sync: boolean
  }
}

export type NodeStatus = {
  endpoint: string
  info?: NodeInfo
  authenticated: boolean
  authRequired: boolean
}

export type LocalMedia = {
  name: string
  url: string
  revoke?: () => void
}

export type RouteState = {
  channel: string
  query?: string
  panels?: string[]
  player?: boolean
}

export type NavigationAdapter = {
  read(): RouteState
  back?(target: RouteState): boolean
  write(state: RouteState, replace?: boolean): void
  subscribe(onChange: (state: RouteState) => void): () => void
}

export type CastDevice = { id: string; name: string }

export type StorageUsage = {
  cacheBytes: number
  downloadsBytes?: number
  browserEstimateBytes?: number
}

export type ClearCacheResult = {
  freedBytes: number
  usage: StorageUsage
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'ready'
  | 'up-to-date'
  | 'error'

export type UpdateRelease = {
  version: string
  currentVersion: string
  pubDate?: string
  notes?: string
}

export type UpdateProgress = {
  downloadedBytes: number
  totalBytes: number | null
}

export type UpdateSnapshot = {
  currentVersion: string
  configured: boolean
  phase: UpdatePhase
  release?: UpdateRelease
  progress?: UpdateProgress
  checkedAt?: number
  error?: string
  releaseUrl: string
}

export type UpdaterAdapter = {
  getState(): Promise<UpdateSnapshot>
  subscribe(cb: (state: UpdateSnapshot) => void): Promise<() => void>
  check(options?: { silent?: boolean }): Promise<UpdateSnapshot>
  download(): Promise<UpdateSnapshot>
  installAndRelaunch(): Promise<void>
  openReleasePage(): Promise<void>
}

export type PlatformAdapter = {
  readonly id: 'desktop' | 'web'
  readonly appVersion?: string
  connect(): Promise<string>
  authHeaders?(): Record<string, string>
  mediaToken?(): string
  credentials?: RequestCredentials
  chooseLocalFiles?(): Promise<LocalMedia[]>
  saveScreenshot(png: Blob, filename?: string): Promise<boolean>
  downloads?: { openFolder(): Promise<void> }
  storage?: {
    usage(): Promise<StorageUsage>
    clearCache(): Promise<ClearCacheResult>
  }
  updater?: UpdaterAdapter
  navigation?: NavigationAdapter
  compat?: {
    start(id: string, token: string): Promise<string>
    stop(token: string): Promise<void>
  }
  cast?: {
    devices(): Promise<CastDevice[]>
    start(id: string, url: string, title: string): Promise<void>
    control(action: 'play' | 'pause' | 'stop'): Promise<void>
    airplayAddress?(url: string): Promise<string>
  }
  floatingPlayer?: {
    size(ratio: number, resize?: ['nw' | 'ne' | 'sw' | 'se', number]): Promise<void>
    drag(offset?: [number, number]): Promise<void>
    close(restore: boolean): Promise<void>
    onClose(cb: () => void): Promise<() => void>
  }
  window?: {
    isFullscreen(): Promise<boolean>
    focusContent(): Promise<void>
    setFullscreen(on: boolean): Promise<void>
    isAlwaysOnTop(): Promise<boolean>
    setAlwaysOnTop(on: boolean): Promise<void>
    onResized(cb: () => void): Promise<() => void>
  }
  node?: {
    getAddress(): string
    setAddress(address: string): Promise<NodeStatus>
    status(): Promise<NodeStatus>
    login(password: string): Promise<NodeStatus>
    logout(): Promise<void>
  }
}
