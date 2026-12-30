import { readFile } from 'node:fs/promises'
import http from 'node:http'
import { after, before, test as nodeTest } from 'node:test'
import { fileURLToPath } from 'node:url'
import { chromium, expect } from '@playwright/test'
import { AxeBuilder } from '@axe-core/playwright'
import { seedLibrary } from './fixtures/library.mjs'
import { backdrop, multiQualityFilm, poster, singleQualityFilm } from './fixtures/films.ts'
import { defaultSources } from '../packages/core/src/sources.ts'
import { fixtureGroups } from './fixtures/catalog.ts'
import { groupId } from '../packages/core/src/films.ts'

const appVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version
const [appMajor, appMinor] = appVersion.split('.').map(Number)
const nextVersion = `${appMajor}.${appMinor + 1}.0`

function parseShard(raw) {
  if (!raw) return null
  const match = /^(\d+)\/(\d+)$/.exec(raw.trim())
  if (!match) throw new Error(`Invalid KURITV_TEST_SHARD: ${raw}`)
  const index = Number(match[1])
  const total = Number(match[2])
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total) {
    throw new Error(`Invalid KURITV_TEST_SHARD range: ${raw}`)
  }
  return { index, total }
}

const shard = parseShard(process.env.KURITV_TEST_SHARD)
let registeredTestIndex = 0
function test(name, ...rest) {
  const current = registeredTestIndex++
  if (shard && current % shard.total !== shard.index - 1) return
  return nodeTest(name, ...rest)
}

let browser
let testServer
let testOrigin
let activeApp = {
  desktop: false,
  api: '/api',
  dist: new URL('../apps/web/dist/', import.meta.url),
  streamHandler: null,
  checkStreamHandler: null,
}

const MIME = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  webmanifest: 'application/manifest+json',
  wasm: 'application/wasm',
  woff2: 'font/woff2',
}

function writeSse(res, event, data) {
  if (res.writableEnded || res.destroyed) return
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

async function serveCatalog(payload, handler, send, signal) {
  const { queries } = payload
  const total = queries.length
  const completed = new Set()
  const films = []
  let final = false
  const emit = (event, data) => {
    if (event === 'batch') {
      completed.add(data.index)
      const q = queries[data.index]
      const source = { kind: q.kind, url: q.url, name: q.sourceName || q.kind }
      for (const film of data.films) films.push({ ...film, source })
    }
    if (event === 'groups' && data.final) final = true
    send(event, data)
  }
  await handler?.(payload, emit, signal)
  queries.forEach((q, index) => {
    if (!completed.has(index)) emit('batch', { index, kind: q.kind, url: q.url, films: [] })
  })
  if (!final) {
    const groups = fixtureGroups(films)
    send('groups', { groups, completed: total, total, final: true })
  }
  send('done', {})
}

before(async () => {
  testServer = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname
    const { desktop, api, dist, streamHandler, checkStreamHandler } = activeApp

    if (!desktop && path === '/api/node') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          name: 'KuriTV',
          version: 'test',
          mode: 'local',
          auth_required: false,
          capabilities: { proxy: true, stream_search: true, downloads: false, sync: false },
        }),
      )
      return
    }
    if (path === api + '/search/stream' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.flushHeaders()
      const controller = new AbortController()
      req.on('close', () => controller.abort())
      try {
        await serveCatalog(payload, streamHandler, (event, data) => writeSse(res, event, data), controller.signal)
      } catch (error) {
        if (!controller.signal.aborted) {
          writeSse(res, 'batch', { index: 0, kind: 'cms', url: '', films: [], error: String(error) })
        }
      } finally {
        if (!res.writableEnded) res.end()
      }
      return
    }
    if (path === api + '/sources/check/stream' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : { sources: [] }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
      })
      res.flushHeaders()
      const controller = new AbortController()
      res.on('close', () => {
        if (!res.writableEnded) controller.abort()
      })
      try {
        if (checkStreamHandler) {
          await checkStreamHandler(payload, (event, data) => writeSse(res, event, data), controller.signal)
        } else {
          const list = Array.isArray(payload.sources) ? payload.sources : []
          for (const item of list) {
            if (controller.signal.aborted) break
            writeSse(res, 'result', { url: item.url, ok: true, latencyMs: 42 })
          }
          if (!controller.signal.aborted) {
            writeSse(res, 'done', { total: list.length, ok: list.length, failed: 0 })
          }
        }
      } finally {
        if (!res.writableEnded) res.end()
      }
      return
    }
    if (path === api + '/sources/probe' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          url: body.url || '',
          probedAt: Math.floor(Date.now() / 1000),
          categories: {},
          parents: {},
          childrenByParent: {},
        }),
      )
      return
    }
    if (path === api + '/media' && url.searchParams.get('image') === '1') {
      const image = url.searchParams.get('url')
      if (image === poster || image === backdrop) {
        const width = image === backdrop ? 640 : 240
        res.writeHead(200, { 'Content-Type': 'image/svg+xml' })
        res.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="360"><rect width="100%" height="100%" fill="#456"/></svg>`)
        return
      }
    }
    if (path.startsWith(api + '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('[]')
      return
    }
    const file = path === '/' ? 'index.html' : path.slice(1)
    const ext = file.match(/\.([a-z0-9]+)$/)?.[1]
    if (!/^(?:assets\/)?[\w.-]+\.(?:html|css|js|webp|svg|webmanifest|wasm|woff2)$/.test(file)) {
      res.writeHead(404)
      res.end()
      return
    }
    try {
      const data = await readFile(fileURLToPath(new URL(file, dist)))
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
      res.end(data)
    } catch {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise((resolve) => testServer.listen(0, '127.0.0.1', resolve))
  testOrigin = 'http://127.0.0.1:' + testServer.address().port
  const channel = process.env.KURITV_BROWSER_CHANNEL
  browser = await chromium.launch(channel ? { channel } : undefined)
})
after(async () => {
  await browser?.close()
  if (testServer) await new Promise((resolve) => testServer.close(resolve))
})

async function openApp(t, app = 'web', options = {}) {
  const desktop = app === 'desktop'
  const origin = testOrigin
  const api = desktop ? '/' + '0'.repeat(32) : '/api'
  const dist = new URL('../apps/' + app + '/dist/', import.meta.url)
  activeApp = { desktop, api, dist, streamHandler: null, checkStreamHandler: null }

  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  t.after(async () => {
    activeApp.streamHandler = null
    activeApp.checkStreamHandler = null
    await context.close()
    expect(errors).toEqual([])
  })
  page.setDefaultTimeout(5000)
  if (desktop) {
    await page.addInitScript(
      ({ endpoint, updaterMode, currentVersion, nextVersion }) => {
        const callbacks = new Map()
        const eventListeners = new Map()
        let nextCallbackId = 1
        let nextEventId = 1
        const defaultRelease = {
          version: nextVersion,
          currentVersion,
          pubDate: '2026-12-30T00:00:00Z',
          notes: '### 更新亮点\n- 支持应用内版本检测与签名校验\n- 支持静默下载并一键覆盖安装',
        }
        let updaterState = {
          currentVersion,
          configured: Boolean(updaterMode),
          phase: 'idle',
          releaseUrl: 'https://github.com/ninja0404/KuriTV/releases',
        }
        const updaterCalls = []
        const emit = (event, payload) => {
          const map = eventListeners.get(event)
          if (!map) return
          for (const handlerId of map.values()) {
            callbacks.get(handlerId)?.({ event, id: handlerId, payload })
          }
        }
        const setUpdaterState = (next) => {
          updaterState = next
          emit('updater:state', updaterState)
          return updaterState
        }
        window.__KURITV_UPDATER_TEST__ = {
          calls: updaterCalls,
          emitState: setUpdaterState,
          getState: () => updaterState,
        }
        window.__TAURI_EVENT_PLUGIN_INTERNALS__ = {
          unregisterListener(event, eventId) {
            eventListeners.get(event)?.delete(eventId)
          },
        }
        window.__TAURI_INTERNALS__ = {
          transformCallback(cb) {
            const id = nextCallbackId++
            callbacks.set(id, cb)
            return id
          },
          invoke: async (cmd, args) => {
            if (cmd === 'plugin:event|listen') {
              const eventId = nextEventId++
              if (!eventListeners.has(args.event)) eventListeners.set(args.event, new Map())
              eventListeners.get(args.event).set(eventId, args.handler)
              return eventId
            }
            if (cmd === 'plugin:event|unlisten') {
              eventListeners.get(args.event)?.delete(args.eventId)
              return
            }
            if (cmd === 'endpoint') return endpoint
            if (cmd === 'storage_usage') return { cacheBytes: 0, downloadsBytes: 0 }
            if (cmd === 'clear_cache') return { freedBytes: 0, usage: { cacheBytes: 0, downloadsBytes: 0 } }
            if (cmd === 'updater_state') return updaterState
            if (cmd === 'updater_check') {
              updaterCalls.push('check')
              if (updaterMode === 'error') {
                return setUpdaterState({
                  ...updaterState,
                  phase: 'error',
                  error: '无法连接更新服务器，请检查网络或代理设置后重试',
                  checkedAt: Date.now(),
                })
              }
              if (updaterMode === 'up-to-date') {
                return setUpdaterState({
                  ...updaterState,
                  phase: 'up-to-date',
                  release: undefined,
                  error: undefined,
                  checkedAt: Date.now(),
                })
              }
              return setUpdaterState({
                ...updaterState,
                phase: 'available',
                release: defaultRelease,
                error: undefined,
                checkedAt: Date.now(),
              })
            }
            if (cmd === 'updater_download') {
              updaterCalls.push('download')
              setUpdaterState({
                ...updaterState,
                phase: 'downloading',
                release: updaterState.release ?? defaultRelease,
                progress: { downloadedBytes: 4_500_000, totalBytes: 10_000_000 },
                error: undefined,
              })
              await new Promise((r) => setTimeout(r, 40))
              if (updaterMode === 'download-error') {
                return setUpdaterState({
                  ...updaterState,
                  phase: 'error',
                  progress: undefined,
                  error: '更新包签名校验未通过，已中止更新以保护安全',
                })
              }
              return setUpdaterState({
                ...updaterState,
                phase: 'ready',
                release: updaterState.release ?? defaultRelease,
                progress: { downloadedBytes: 10_000_000, totalBytes: 10_000_000 },
                error: undefined,
              })
            }
            if (cmd === 'updater_install') {
              updaterCalls.push('install')
              return
            }
            if (cmd === 'updater_open_releases') {
              updaterCalls.push('open_releases')
              return
            }
            return []
          },
        }
      },
      { endpoint: origin + api, updaterMode: options.updaterMode ?? null, currentVersion: appVersion, nextVersion },
    )
  }

  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    return route.continue()
  })

  async function mountStream(handler) {
    activeApp.streamHandler = handler
  }

  async function mountCheckStream(handler) {
    activeApp.checkStreamHandler = handler
  }

  await page.goto(origin)
  const button = (name) => page.getByRole('button', { name, exact: true })
  return { page, button, mountStream, mountCheckStream, origin }
}

const enabledGuomanIds = new Set(
  defaultSources
    .filter((s) => s.enabled && s.kind === 'cms')
    .map((s) => s.categories?.国漫)
    .filter((id) => Number.isInteger(id) && id > 0),
)

async function openAnime(button) {
  activeApp.streamHandler = ({ queries }, emit) => {
    if (!queries.some((q) => enabledGuomanIds.has(q.category) && q.page === 1)) return
    queries.forEach(({ kind, url }, index) => emit('batch', { index, kind, url, films: [] }))
    const total = queries.length
    const groups = fixtureGroups([multiQualityFilm, singleQualityFilm])
    emit('groups', { groups, completed: total, total, final: true })
  }
  await button('动漫').click()
  await button('国漫').click()
}

test('海报失效时优先使用组内封面，跨源补图必须是同一作品', async (t) => {
  const { page, button } = await openApp(t)
  const sources = ['a', 'b'].map((name) => ({ kind: 'cms', name, url: 'https://' + name + '.test/api' }))
  const film = { ...multiQualityFilm, source: sources[0], douban: '37663010', image: 'https://cdn.test/missing.png' }
  const grouped = { ...singleQualityFilm, source: sources[0], image: film.image }
  const unmatched = { ...film, title: '远行', key: 'trip', douban: '37663014' }
  const requests = []
  await page.route('**/api/search', (route) => {
    const { query, url } = route.request().postDataJSON()
    requests.push([query, url])
    const wrong = { ...(query === film.title ? film : unmatched), douban: '37663011', image: backdrop }
    const matches = query === film.title ? [{ ...film, image: poster }] : []
    return route.fulfill({ json: [wrong, ...matches] })
  })
  await seedLibrary(page, {
    sources: sources.map((source) => ({ ...source, enabled: true })),
    favorites: [film, { ...grouped, alternatives: [{ ...grouped, source: sources[1], image: poster }] }, unmatched],
  })
  await page.reload()
  await button('我的收藏').click()
  for (const title of [grouped.title, film.title]) {
    await expect(button('播放 ' + title).locator('img')).toHaveAttribute('src', /poster\.webp&image=1/)
  }
  await expect(button('播放 远行').locator('.fallback')).toHaveText('远行')
  expect(requests.sort()).toEqual([[film.title, sources[1].url], [unmatched.title, sources[1].url]].sort())
})

test('web 动漫分类与无结果搜索不注入内置片单', async (t) => {
  const { page, button } = await openApp(t)
  const saved = {
    ...singleQualityFilm,
    title: '春之旅',
    image: '/art/spring.webp',
    source: { kind: 'studio', name: '工作室', url: '' },
  }
  await seedLibrary(page, { favorites: [saved], history: [{ film: saved, line: 0, ep: 0, time: 25, duration: 90 }] })
  await page.reload()
  await button('动漫').click()
  await expect(button('国漫')).toBeVisible()
  await expect(button('动画短片')).toHaveCount(0)
  const field = page.getByRole('combobox', { name: '搜索影片' })
  await field.fill('春之旅')
  await expect(page.getByRole('grid', { name: '搜索建议' })).toHaveCount(0)
  await field.press('Enter')
  await expect(page.getByRole('region', { name: '搜索' }).getByText('没有匹配的内容', { exact: true })).toBeVisible()
  await expect(button('播放 春之旅')).toHaveCount(0)
  await button('我的收藏').click()
  await expect(button('播放 春之旅')).toBeVisible()
  await button('观看历史').click()
  await expect(button('播放 春之旅')).toBeVisible()
})

async function chooseSelect(page, combobox, optionLabel) {
  await combobox.click()
  const listbox = page.getByRole('listbox')
  await expect(listbox).toBeVisible()
  await listbox.getByRole('option', { name: optionLabel, exact: true }).click()
  await expect(listbox).toHaveCount(0)
}

test('desktop 断网后首次打开下载管理仍能加载本地页面并调整并发', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await button('下载管理').waitFor()
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'onLine', { value: false })
    window.dispatchEvent(new Event('offline'))
  })
  await button('查看离线视频').click()
  await expect(page.getByRole('heading', { name: '下载管理', exact: true })).toBeVisible()
  await expect(page.getByText('暂无下载任务')).toBeVisible()
  await button('设置').click()
  const concurrency = page.getByRole('combobox', { name: '同时下载', exact: true })
  await chooseSelect(page, concurrency, '6 个任务')
  await expect(concurrency).toHaveText('6 个任务')
})

test('分类与搜索共享加载和重试，横屏加载提示避开顶栏', async (t) => {
  const { page, button } = await openApp(t)
  const pending = Promise.withResolvers()
  await page.route(
    '**/assets/Discover-*.js',
    async (route) => {
      await pending.promise
      await route.abort()
    },
    { times: 1 },
  )
  await button('电影').click()
  await expect(page.getByRole('status', { name: '正在加载页面' })).toBeVisible()
  const input = page.getByLabel('搜索影片', { exact: true })
  await input.fill('山海')
  await input.press('Enter')
  await expect(page).toHaveURL(/\/search\?q=/)
  await page.setViewportSize({ width: 780, height: 390 })
  const loading = page.getByRole('status', { name: '正在加载页面' }).locator('svg')
  await expect(loading).toBeVisible()
  const header = await page.getByRole('banner').boundingBox()
  expect((await loading.boundingBox()).y).toBeGreaterThanOrEqual(header.y + header.height)
  await expect(button('返回频道')).toBeVisible()
  pending.resolve()
  await expect(page.getByRole('alert')).toHaveText('页面加载失败')
  await button('重试').click()
  await expect(page.getByRole('region', { name: '搜索', exact: true })).toBeVisible()
  await button('返回频道').click()
  await expect(page.getByRole('region', { name: '电影', exact: true })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('首次加载设置失败仍可返回，重试成功后再次打开正常', async (t) => {
  const { page, button } = await openApp(t)
  await page.route('**/assets/Settings-*.js', (route) => route.abort(), { times: 1 })
  await button('设置').click()
  await expect(page.getByRole('alert')).toHaveText('页面加载失败')
  await expect(button('返回精选')).toBeVisible()
  await button('重试').click()
  const heading = page.getByRole('heading', { name: '设置', exact: true })
  await expect(heading).toBeVisible()
  await button('返回精选').click()
  await expect(heading).toHaveCount(0)
  await button('设置').click()
  await expect(heading).toBeVisible()
})

for (const target of ['desktop', 'web']) {
  test(target + ' 首页按实际请求控制脚本总量，分类页和设置按需加载', async (t) => {
    const { page, button } = await openApp(t, target)
    await button('设置').waitFor()
    const scripts = () =>
      page.evaluate(() =>
        performance.getEntriesByType('resource')
          .filter((r) => r.name.endsWith('.js'))
          .map((r) => ({ url: r.name, bytes: r.decodedBodySize })),
      )
    const home = await scripts()
    const bytes = home.reduce((sum, r) => sum + r.bytes, 0)
    expect(home.length).toBeGreaterThan(0)
    expect(home.every((r) => r.bytes > 0)).toBe(true)
    expect(bytes).toBeLessThan(900_000)
    expect(home.some((r) => /\/(Discover|Settings|Sources|Downloads|backup)-/.test(r.url))).toBe(false)
    await button('电影').click()
    await page.getByRole('region', { name: '电影', exact: true }).waitFor()
    expect((await scripts()).some((r) => r.url.includes('/Discover-'))).toBe(true)
    await button('设置').click()
    await page.getByRole('heading', { name: '设置', exact: true }).waitFor()
    const opened = await scripts()
    expect(opened.some((r) => r.url.includes('/Settings-'))).toBe(true)
    expect(opened.some((r) => r.url.includes('/backup-'))).toBe(false)
  })
}

for (const app of ['web', 'desktop']) {
  test(app + ' 打开链接后表单保持可操作，Esc 关闭', async (t) => {
    const { page, button } = await openApp(t, app)
    await button('打开视频').click()
    await button('打开链接').click()
    const dialog = page.getByRole('dialog', { name: '打开链接' })
    const link = dialog.getByRole('textbox', { name: '视频链接' })
    await expect(link).toBeVisible()
    await link.fill('https://example.test/movie.mp4')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
  })
}

test('desktop 首页翻页按钮不显示气泡，保留读屏名称与键盘操作', async (t) => {
  const { page, button, mountStream } = await openApp(t, 'desktop')
  const films = Array.from({ length: 9 }, (_, i) => ({
    title: '剧集' + i,
    year: '2025',
    key: String(i),
    genre: '国产剧',
    summary: '',
    note: '',
    lines: [],
    image: poster,
  }))
  await mountStream((payload, emit) => {
    payload.queries.forEach((q, index) => {
      emit('batch', { index, kind: q.kind, url: q.url, category: q.category ?? undefined, films })
    })
  })
  await page.reload()
  const prev = button('电视剧 上一页')
  const next = button('电视剧 下一页')
  await expect(prev).toHaveAttribute('aria-disabled', 'true')
  for (const arrow of [prev, next]) {
    await arrow.hover()
    await arrow.focus()
    await expect(arrow).toBeFocused()
    expect(await arrow.getAttribute('data-tip')).toBeNull()
    expect(await arrow.getAttribute('title')).toBeNull()
  }
  await next.click()
  await expect(next).toHaveAttribute('aria-disabled', 'true')
  await prev.press('ArrowLeft')
  await expect(prev).toHaveAttribute('aria-disabled', 'true')
})

test('web 从设置返回电影后，浏览器后退应回到精选', async (t) => {
  const { page, button, origin } = await openApp(t)
  await button('电影').click()
  await button('设置').click()
  await button('返回电影').click()
  await expect(button('电影')).toHaveAttribute('aria-current', 'page')
  await button('电影').click()
  await page.goBack()
  await expect(page).toHaveURL(origin + '/')
  await expect(button('精选')).toHaveAttribute('aria-current', 'page')
})

test('web 浏览器后退关闭播放器并留在国漫', async (t) => {
  const { page, button } = await openApp(t)
  await openAnime(button)
  await button('播放 星轨').click()
  await expect(page.locator('video')).toBeAttached()
  await page.goBack()
  await expect(page.locator('video')).toHaveCount(0)
  await expect(button('国漫')).toHaveAttribute('aria-pressed', 'true')
})

for (const [label, data, message] of [
  ['缺少版本号', {}, '不支持此备份版本'],
  ['旧版 v1 备份', { version: 1, history: [] }, '不支持此备份版本'],
  ['v2 字段损坏', { version: 2, history: [{}] }, '备份文件格式无效'],
]) {
  test(`web 导入异常数据后仍能打开观看历史 · ${label}`, async (t) => {
    const { page, button } = await openApp(t)
    await button('设置').click()
    await page.locator('input[type=file]').setInputFiles({
      name: 'backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(data)),
    })
    await expect(page.getByRole('status').filter({ hasText: message })).toBeVisible()
    await button('观看历史').click()
    await expect(page.getByText('还没有观看记录')).toBeVisible()
  })
}

test('web 切换节点不会把之前的搜索词发给新节点', async (t) => {
  const { page, button, origin } = await openApp(t)
  const queries = []
  await page.route('**/other/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/search')) queries.push(route.request().postDataJSON().query)
    if (path.endsWith('/search/stream')) {
      const body = route.request().postDataJSON()
      if (body.query) queries.push(body.query)
      for (const q of body.queries ?? []) if (q.query) queries.push(q.query)
      let stream = ''
      await serveCatalog(body, null, (event, data) => {
        stream += 'event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'
      })
      return route.fulfill({ contentType: 'text/event-stream; charset=utf-8', body: stream })
    }
    return route.fulfill({
      json: path.endsWith('/node') ? { name: '新节点', version: 'test', auth_required: false } : [],
    })
  })
  const input = page.getByLabel('搜索影片', { exact: true })
  await input.fill('山海')
  await input.press('Enter')
  await expect(page).toHaveURL(/\/search\?q=/)
  await button('设置').click()
  await page.getByLabel('节点地址').fill(origin + '/other/api')
  await button('切换节点').click()
  await expect(page.getByText('新节点 · vtest')).toBeVisible()
  await expect(button('返回精选')).toBeVisible()
  expect(queries).not.toContain('山海')
})

test('web 恢复默认节点时不会沿用上一个节点的密码输入', async (t) => {
  const { page, origin } = await openApp(t)
  await page.route('**/api/node', (r) => r.fulfill({ json: { name: '已锁定', auth_required: true } }))
  await page.route('**/api/auth/status', (r) => r.fulfill({ json: { required: true, authenticated: false } }))
  await page.evaluate((url) => localStorage.setItem('kuritv.web.node', url), origin + '/other/api')
  await page.reload()
  const input = page.getByLabel('节点访问密码')
  await input.fill('test')
  await page.keyboard.press('Escape')
  const restore = page.getByRole('button', { name: '恢复默认节点' })
  await restore.click()
  await expect(restore).toHaveCount(0)
  await expect(input).toHaveValue('')
})

function catalog(name, host, numbers = ['01', '02']) {
  return {
    name,
    url: 'https://' + host + '.test/api',
    episodes: numbers.map((number) => ({
      name: '第' + number + '集',
      url: 'https://' + host + '.test/' + number + '/index.m3u8',
    })),
  }
}

function show(source, title) {
  return {
    key: title,
    title,
    year: '2025',
    genre: '国产剧',
    lines: [{ name: '高清', episodes: source.episodes }],
  }
}

async function searchCatalog(page, mountStream, term, sources, respond) {
  await seedLibrary(page, {
    sources: sources.map(({ name, url }) => ({ name, kind: 'cms', url, enabled: true })),
  })
  await page.reload()
  await mountStream(async (payload, emit, signal) => {
    await Promise.all(
      payload.queries.map(async (q, index) => {
        const source = sources.find((s) => s.url === q.url)
        if (!source || q.query !== term) {
          emit('batch', { index, kind: q.kind, url: q.url, films: [] })
          return
        }
        const reply = await respond(source, q.page)
        if (signal.aborted) return
        if (reply.status && reply.status >= 400) {
          emit('batch', { index, kind: q.kind, url: q.url, films: [], error: reply.body || '请求失败' })
        } else {
          emit('batch', { index, kind: q.kind, url: q.url, films: reply.json || [] })
        }
      }),
    )
  })
  const input = page.getByLabel('搜索影片', { exact: true })
  await input.fill(term)
  await input.press('Enter')
  return page.getByRole('region', { name: '搜索', exact: true })
}

test('web 检索断流时保留已到影片，滚动不跳页，重试只补查未到批次', async (t) => {
  const { page, mountStream } = await openApp(t)
  const fast = catalog('已返回源', 'arrived')
  const missing = catalog('未返回源', 'missing')
  const attempts = []
  await page.route('**/search/stream', (route) => {
    const { query, queries } = route.request().postDataJSON()
    if (query !== '断流验证' || attempts.length) return route.fallback()
    const index = queries.findIndex((q) => q.url === fast.url)
    const batch = { index, kind: 'cms', url: fast.url, films: [show(fast, '断流验证甲')] }
    attempts.push([fast.url, queries[index].page])
    return route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: batch\ndata: ' + JSON.stringify(batch) + '\n\n',
    })
  })
  const results = await searchCatalog(page, mountStream, '断流验证', [fast, missing], (source, number) => {
    attempts.push([source.url, number])
    return { json: number === 1 ? [show(source, '断流验证乙')] : [] }
  })
  const retry = results.getByRole('button', { name: '重试' })
  const titles = results.locator('.card-name')
  await expect(retry).toBeVisible()
  await expect(titles).toHaveText(['断流验证甲'])
  await retry.hover()
  await page.mouse.wheel(0, 600)
  await retry.click()
  await expect(titles).toHaveText(['断流验证甲', '断流验证乙'])
  await expect(retry).toHaveCount(0)
  expect(attempts.filter(([, number]) => number === 1)).toEqual([[fast.url, 1], [missing.url, 1]])
  expect(attempts[1]).toEqual([missing.url, 1])
})

test('web 搜索先显示快源，迟到的同名结果合并，局部失败不打断浏览', async (t) => {
  const { page, mountStream } = await openApp(t)
  const slow = catalog('慢速测试源', 'slow')
  const fast = catalog('快速测试源', 'fast')
  const down = catalog('故障测试源', 'down')
  const gate = Promise.withResolvers()
  const results = await searchCatalog(page, mountStream, '归途', [slow, fast, down], async (source, number) => {
    if (number > 1) return { json: [] }
    if (source === down) return { status: 502, body: '测试源无法连接' }
    if (source === slow) await gate.promise
    const titles = source === slow ? ['归途山海', '归途故园'] : ['归途故园', '归途远行']
    return { json: titles.map((title) => show(source, title)) }
  })
  const names = results.locator('.card-name')
  const initial = ['归途故园', '归途远行']
  const sourceUI = /测试源|\d+\s*个(?:来源|片源|源无结果)|片源管理|连接失败|重试/
  try {
    await expect(names).toHaveText(initial)
    await expect(results).toHaveAttribute('aria-busy', 'true')
    await expect(results).not.toContainText(sourceUI)
  } finally {
    gate.resolve()
  }
  await expect(names).toHaveCount(3)
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  await expect(names).toHaveText([...initial, '归途山海'])
  await expect(results).not.toContainText(sourceUI)
  await expect(results.getByRole('button', { name: /片源|来源|重试/ })).toHaveCount(0)
  await expect(results.getByRole('tab', { name: /全部\s*3/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /电视剧\s*3/ })).toBeVisible()
})

test('web 搜索滚动到底部自动加载，合并跨页重复项并在重复末页停止', async (t) => {
  const { page, mountStream } = await openApp(t)
  const numbers = []
  const titles = Array.from({ length: 96 }, (_, i) => '长列表剧集' + String(i + 1).padStart(3, '0'))
  const results = await searchCatalog(page, mountStream, '长列表剧集', [catalog('分页源', 'pages')], (source, number) => {
    numbers.push(number)
    const rows = number === 1 ? titles.slice(0, 72) : number <= 3 ? titles.slice(70) : []
    return { json: rows.map((title) => show(source, title)) }
  })
  const names = results.locator('.card-name')
  const more = results.getByRole('button', { name: /显示更多|加载更多|下一页/ })
  await expect(names.first()).toHaveText(titles[0])
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  await expect(more).toHaveCount(0)
  expect(numbers).toEqual([1])
  const scroll = page.locator('.scroll.overlay-page')
  const nearEnd = () => scroll.evaluate((el) => el.scrollTo(0, el.scrollHeight - el.clientHeight - 16))
  await expect
    .poll(async () => {
      await nearEnd()
      return names.count()
    })
    .toBe(titles.length)
  await expect(names).toHaveText(titles)
  await expect
    .poll(async () => {
      await nearEnd()
      return numbers.length
    })
    .toBe(3)
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  await scroll.evaluate(async (el) => {
    const paint = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    el.scrollTop = 0
    await paint()
    el.scrollTop = el.scrollHeight
    await paint()
  })
  await expect(names).toHaveText(titles)
  await expect(more).toHaveCount(0)
  expect(numbers).toEqual([1, 2, 3])
})

const seriesTitle = '选集测试剧'
const sourceNames = /主片源|失效片源|缺集片源|可用片源/

function streamInfForHeight(height) {
  if (height >= 2000) return 'BANDWIDTH=12000000,RESOLUTION=3840x2160'
  if (height >= 1000) return 'BANDWIDTH=3200000,RESOLUTION=1920x1080'
  if (height >= 700) return 'BANDWIDTH=1800000,RESOLUTION=1280x720'
  if (height >= 460) return 'BANDWIDTH=900000,RESOLUTION=854x480'
  return 'BANDWIDTH=550000,RESOLUTION=640x360'
}

async function openSeries(t, sources, streams, expired, options = {}) {
  const { page, button, mountStream } = await openApp(t)
  const gate = Promise.withResolvers()
  const results = await searchCatalog(page, mountStream, seriesTitle, sources, async (source, number) => {
    if (number > 1) return { json: [] }
    if (source !== sources[0]) await gate.promise
    return { json: [options.buildFilm ? options.buildFilm(source) : show(source, seriesTitle)] }
  })
  const select = button('选集 ' + seriesTitle)
  try {
    await expect(select).toBeVisible()
  } finally {
    gate.resolve()
  }
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  await page.evaluate(() => {
    const canPlayType = HTMLVideoElement.prototype.canPlayType
    HTMLVideoElement.prototype.canPlayType = function (type) {
      return /mpegurl/i.test(type) ? '' : canPlayType.call(this, type)
    }
  })
  const manifests = new Set()
  const sampled = new Map()
  const playing = []
  const sample = Buffer.alloc(131072)
  for (let i = 0; i < sample.length; i += 188) sample[i] = 0x47
  await page.route(
    (url) => url.pathname === '/api/media' || url.pathname === '/api/media/index.m3u8',
    async (route) => {
      const request = route.request()
      const proxy = new URL(request.url())
      const url = proxy.searchParams.get('url')
      const manifest = new URL('index.m3u8', url).href
      const config = streams.get(manifest)
      const height = typeof config === 'object' && config ? config.height : config
      if (request.method() !== 'GET') return route.fulfill({ status: 405 })
      if (url === manifest) {
        manifests.add(manifest)
        if (typeof config === 'object' && config?.wait) await config.wait
      }
      if (!height) return route.fulfill({ status: 502, body: 'Bad Gateway' })
      const playlist = new URL('level.m3u8', url).href
      const segment = new URL('first.ts', url).href
      if (proxy.pathname === '/api/media/index.m3u8' && (url === manifest || url === playlist)) {
        const body =
          height === 'raw' || url === playlist
            ? '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6,\n/api/media?url=' +
              encodeURIComponent(segment) +
              '\n#EXT-X-ENDLIST\n'
            : '#EXTM3U\n#EXT-X-STREAM-INF:' +
              streamInfForHeight(height) +
              '\n/api/media/index.m3u8?url=' +
              encodeURIComponent(playlist) +
              '\n'
        return route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body })
      }
      if (url !== segment || proxy.pathname !== '/api/media') return route.fulfill({ status: 404 })
      const range = request.headers().range
      if (range) {
        sampled.set(manifest, range)
        return route.fulfill({
          status: 206,
          headers: { 'Content-Range': 'bytes 0-131071/655360' },
          contentType: 'video/mp2t',
          body: sample,
        })
      }
      playing.push(manifest)
      if (manifest === expired) return route.fulfill({ status: 403 })
      // Keep playback buffering so decoding synthetic TS packets cannot trigger another recovery.
      return new Promise((resolve) => page.once('close', resolve))
    },
  )

  await expect(results.locator('.card')).toHaveCount(1)
  await expect(results.locator('.card')).not.toContainText(/\d+\s*个来源/)
  await select.click()
  const dialog = page.getByRole('dialog', { name: seriesTitle })
  await expect(dialog).not.toContainText(sourceNames)
  await expect(dialog.getByRole('button', { name: /来源|片源|线路/ })).toHaveCount(0)
  await expect(button('第01集')).toHaveText('01')
  await expect(button('第02集')).toHaveText('02')
  expect(manifests.size).toBe(0)
  return { page, button, manifests, sampled, playing, dialog }
}

async function expectSecondEpisode(page) {
  const bar = page.locator('.player-top')
  await expect(bar).toContainText(seriesTitle + ' · 第02集')
  await expect(bar).not.toContainText(sourceNames)
  await expect(page.getByRole('button', { name: '换源续播' })).toHaveCount(0)
}

test('web 自动选线仅播放可用的第02集，跳过 502 和缺集线路', async (t) => {
  const primary = catalog('主片源', 'primary')
  const bad = catalog('失效片源', 'broken')
  const missing = catalog('缺集片源', 'missing', ['01', '03'])
  const backup = catalog('可用片源', 'backup', ['02', '03'])
  const target = backup.episodes[0].url
  const { page, button, manifests, sampled, playing } = await openSeries(
    t,
    [primary, bad, missing, backup],
    new Map([[target, 1080]]),
  )
  await button('第02集').click()
  await expect.poll(() => playing).toEqual([target])
  expect(sampled.get(target)).toBe('bytes=0-131071')
  expect(manifests).toEqual(new Set([primary.episodes[1].url, bad.episodes[1].url, target]))
  await expectSecondEpisode(page)
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('web 自动优先高清线，正式播放失效时自动续播，次级切换片源锁定后不回退', async (t) => {
  const primary = catalog('主片源', 'primary')
  const backup = catalog('可用片源', 'backup', ['02', '03'])
  const sd = primary.episodes[1].url
  const hd = backup.episodes[0].url
  const { page, button, sampled, playing } = await openSeries(
    t,
    [primary, backup],
    new Map([
      [hd, 1080],
      [sd, 360],
    ]),
    hd,
  )
  await button('第02集').click()
  await expect.poll(() => playing, { timeout: 10000 }).toEqual([hd, sd])
  expect(sampled.get(hd)).toBe('bytes=0-131071')
  expect(sampled.get(sd)).toBe('bytes=0-131071')
  await expectSecondEpisode(page)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.locator('.toolbar').getByRole('button', { name: '线路' })).toHaveCount(0)
  const qualityBtn = button('清晰度')
  await expect(qualityBtn).toHaveText('360P')
  await qualityBtn.click()
  const qualityPanel = page.locator('.player-panel[aria-label="清晰度"]')
  await expect(qualityPanel.getByRole('button', { name: /自动.*当前 360P/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(qualityPanel.getByRole('button', { name: '1080P 蓝光', exact: true })).toBeVisible()
  await expect(qualityPanel.getByRole('button', { name: '360P 流畅', exact: true })).toBeVisible()
  await qualityPanel.getByRole('button', { name: /切换片源 \(2\)/ }).click()
  const lines = page.locator('.player-panel[aria-label="切换片源"]')
  await expect(lines.getByRole('button', { name: '返回', exact: true })).toBeVisible()
  await expect(lines.getByRole('button', { name: /自动选择.*优先高画质与流畅线路/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(lines.getByRole('button', { name: /主片源.*360P/ })).toBeVisible()
  await expect(lines.getByRole('button', { name: /^线路 \d+$/ })).toHaveCount(0)
  await lines.getByRole('button', { name: /可用片源.*1080P/ }).click()
  await expect(page.getByRole('alert')).toContainText('403')
  await expect(button('重新加载')).toBeVisible()
  await expect(
    page.locator('.play-state').getByRole('button', { name: '切换片源', exact: true }),
  ).toBeVisible()
  await expect(button('播放')).toBeVisible()
  await expect(button('暂停')).toHaveCount(0)
  await expectSecondEpisode(page)
  expect(playing).toEqual([hd, sd, hd])
})

test('web 单码率无标注片源通过真实 videoHeight 兜底识别清晰度，主工具栏不暴露线路', async (t) => {
  const single = catalog('单源资源', 'single')
  const target = single.episodes[1].url
  const { page, button, playing } = await openSeries(t, [single], new Map([[target, 'raw']]))
  await button('第02集').click()
  await expect.poll(() => playing).toEqual([target])
  await expect(page.locator('.toolbar').getByRole('button', { name: '线路' })).toHaveCount(0)
  const qualityBtn = button('清晰度')
  await expect(qualityBtn).toBeVisible()
  await expect(qualityBtn).toHaveText('清晰度')

  await page.evaluate(() => {
    const v = document.querySelector('video')
    Object.defineProperty(v, 'videoWidth', { configurable: true, get: () => 1920 })
    Object.defineProperty(v, 'videoHeight', { configurable: true, get: () => 1080 })
    v.dispatchEvent(new Event('loadedmetadata'))
  })
  await expect(qualityBtn).toHaveText('1080P')
  await qualityBtn.click()
  const panel = page.locator('.player-panel[aria-label="清晰度"]')
  await expect(panel.getByRole('button', { name: '1080P 蓝光', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(panel).toContainText('当前影片仅提供此画质')
  await expect(panel.getByRole('button', { name: /切换片源/ })).toHaveCount(0)

  await page.evaluate(() => {
    const v = document.querySelector('video')
    Object.defineProperty(v, 'videoWidth', { configurable: true, get: () => 3840 })
    Object.defineProperty(v, 'videoHeight', { configurable: true, get: () => 2160 })
    v.dispatchEvent(new Event('resize'))
  })
  await expect(qualityBtn).toHaveText('4K')
  await expect(panel.getByRole('button', { name: '4K 超清', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
})

test('web 时间轴只标出可回看的实际缓冲区间，跳过空档并同步淘汰', async (t) => {
  const first = catalog('主片源', 'main')
  const target = first.episodes[1].url
  const { page, button, playing } = await openSeries(t, [first], new Map([[target, 'raw']]))
  await button('第02集').click()
  await expect.poll(() => playing).toEqual([target])
  const update = (ranges) =>
    page
      .locator('video')
      .first()
      .evaluate((v, spans) => {
        Object.defineProperty(v, 'duration', { configurable: true, value: 6 })
        v.dispatchEvent(new Event('durationchange'))
        Object.defineProperty(v, 'buffered', {
          configurable: true,
          value: { length: spans.length, start: (i) => spans[i][0], end: (i) => spans[i][1] },
        })
        v.dispatchEvent(new Event('progress'))
      }, ranges)
  const bars = page.locator('.timeline-cache')
  await update([
    [0, 1.5],
    [3, 6],
  ])
  await expect(bars).toHaveCount(2)
  expect(await bars.evaluateAll((nodes) => nodes.map((el) => [el.style.left, el.style.width]))).toEqual([
    ['0%', '25%'],
    ['50%', '50%'],
  ])
  const slider = page.getByRole('slider', { name: '播放进度' })
  const track = await slider.boundingBox()
  const center = track.y + track.height / 2
  const cacheCenter = async () => {
    const rect = await bars.first().boundingBox()
    return rect.y + rect.height / 2
  }
  await slider.hover()
  await expect.poll(cacheCenter).toBeCloseTo(center, 0)
  await slider.focus()
  await page.mouse.move(track.x, track.y - 40)
  await expect.poll(cacheCenter).toBeCloseTo(center, 0)
  await slider.blur()
  await expect.poll(cacheCenter).toBeCloseTo(center, 0)
  await update([[3, 6]])
  await expect(bars).toHaveCount(1)
  await update([])
  await expect(bars).toHaveCount(0)
})

test('web 当前片源与底栏同步跟随播放尺寸，其他片源保留探测结果', async (t) => {
  const first = catalog('主片源', 'main')
  const other = catalog('备选源', 'other')
  const target = first.episodes[1].url
  const gate = Promise.withResolvers()
  const { page, button, playing } = await openSeries(
    t,
    [first, other],
    new Map([
      [target, 480],
      [other.episodes[1].url, { height: 1080, wait: gate.promise }],
    ]),
  )
  try {
    await button('第02集').click()
    await expect.poll(() => playing).toEqual([target])
    await expect(button('清晰度')).toHaveText('480P')
  } finally {
    gate.resolve()
  }
  const resize = (height) =>
    page
      .locator('video')
      .first()
      .evaluate((v, value) => {
        Object.defineProperty(v, 'videoHeight', { configurable: true, value })
        v.dispatchEvent(new Event('resize'))
      }, height)
  await resize(720)
  await expect(button('清晰度')).toHaveText('720P')
  await button('清晰度').click()
  const panel = page.locator('.player-panel')
  await expect(panel.getByRole('button', { name: /自动.*当前 720P/ })).toBeVisible()
  await panel.getByRole('button', { name: /切换片源/ }).click()
  await expect(panel.getByRole('button', { name: /主片源 · 720P.*当前/ })).toBeVisible()
  await resize(360)
  await expect(button('清晰度')).toHaveText('360P')
  await expect(panel.getByRole('button', { name: /主片源 · 360P.*当前/ })).toBeVisible()
  await expect(panel.getByRole('button', { name: /备选源 · 1080P/ })).toBeVisible()
  expect(playing).toEqual([target])
})

test('web 后台静默补探跨源清晰度并支持自由切档，次级切换片源支持多入口与同源线路区分', async (t) => {
  const fast = catalog('魔都资源', 'modu')
  const hdSource = catalog('非凡资源', 'feifan')
  const uhdSource = catalog('极速资源', 'uhd')
  const fastMain = fast.episodes[1].url
  const fastBackup = 'https://modu.test/02-backup/index.m3u8'
  const hdUrl = hdSource.episodes[1].url
  const uhdUrl = uhdSource.episodes[1].url
  const gate = Promise.withResolvers()

  const { page, button, playing } = await openSeries(
    t,
    [fast, hdSource, uhdSource],
    new Map([
      [fastMain, 720],
      [fastBackup, { height: 480, wait: gate.promise }],
      [hdUrl, { height: 1080, wait: gate.promise }],
      [uhdUrl, { height: 2160, wait: gate.promise }],
    ]),
    undefined,
    {
      buildFilm: (source) => {
        if (source !== fast) return show(source, seriesTitle)
        return {
          key: seriesTitle,
          title: seriesTitle,
          year: '2025',
          genre: '国产剧',
          lines: [
            { name: '主线', episodes: fast.episodes },
            {
              name: '备用',
              episodes: [
                { name: '第01集', url: 'https://modu.test/01-backup/index.m3u8' },
                { name: '第02集', url: fastBackup },
              ],
            },
          ],
        }
      },
    },
  )

  try {
    await button('第02集').click()
    await expect.poll(() => playing, { timeout: 10000 }).toEqual([fastMain])
    const qualityBtn = button('清晰度')
    await expect(qualityBtn).toHaveText('720P')
    await expect(page.locator('.toolbar').getByRole('button', { name: '线路' })).toHaveCount(0)
  } finally {
    gate.resolve()
  }

  await button('清晰度').click()
  const qualityPanel = page.locator('.player-panel[aria-label="清晰度"]')
  await expect(qualityPanel.getByRole('button', { name: '4K 超清', exact: true })).toBeVisible({
    timeout: 8000,
  })
  await expect(qualityPanel.getByRole('button', { name: '1080P 蓝光', exact: true })).toBeVisible()
  await expect(qualityPanel.getByRole('button', { name: '720P 高清', exact: true })).toBeVisible()
  await expect(qualityPanel.getByRole('button', { name: '480P 标清', exact: true })).toBeVisible()
  await expect(qualityPanel.getByRole('button', { name: /自动.*当前 720P/ })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  expect(playing).toEqual([fastMain])

  await qualityPanel.getByRole('button', { name: '1080P 蓝光', exact: true }).click()
  await expect.poll(() => playing, { timeout: 10000 }).toEqual([fastMain, hdUrl])
  await expect(button('清晰度')).toHaveText('1080P')

  await button('清晰度').click()
  await expect(qualityPanel.getByRole('button', { name: '1080P 蓝光', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await qualityPanel.getByRole('button', { name: /切换片源 \(4\)/ }).click()
  const linesPanel = page.locator('.player-panel[aria-label="切换片源"]')
  await expect(linesPanel.getByRole('button', { name: /魔都资源 · 主线 · 720P/ })).toBeVisible()
  await expect(linesPanel.getByRole('button', { name: /魔都资源 · 备用 · 480P/ })).toBeVisible()
  await expect(linesPanel.getByRole('button', { name: /非凡资源 · 1080P/ })).toBeVisible()
  await expect(linesPanel.getByRole('button', { name: /极速资源 · 4K/ })).toBeVisible()

  await linesPanel.getByRole('button', { name: '返回', exact: true }).click()
  await expect(page.locator('.player-panel[aria-label="清晰度"]')).toBeVisible()

  await button('播放设置').click()
  const optionsPanel = page.locator('.player-panel[aria-label="播放设置"]')
  await optionsPanel.getByRole('button', { name: /切换片源 \(4\)/ }).click()
  await expect(linesPanel).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(optionsPanel).toBeVisible()
  await expect(optionsPanel.getByRole('button', { name: /切换片源/ })).toBeFocused()

  await optionsPanel.getByRole('button', { name: /切换片源 \(4\)/ }).click()
  await linesPanel.getByRole('button', { name: /魔都资源 · 备用 · 480P/ }).click()
  await expect.poll(() => playing, { timeout: 10000 }).toEqual([fastMain, hdUrl, fastBackup])
  await expect(button('清晰度')).toHaveText('480P')
})

test('web 在线影片清晰度面板支持多档固定画质切换与单画质常驻展示', async (t) => {
  const { page, button } = await openApp(t)
  await page.route('**/api/media?*', () => new Promise((resolve) => page.once('close', resolve)))
  await openAnime(button)
  await button('播放 星轨').click()
  await expect(page.locator('video')).toBeAttached()
  await expect(page.locator('.toolbar').getByRole('button', { name: '线路' })).toHaveCount(0)
  const qualityBtn = button('清晰度')
  await expect(qualityBtn).toHaveText('1080P')
  await qualityBtn.click()
  const panel = page.locator('.player-panel[aria-label="清晰度"]')
  await expect(panel.getByRole('button', { name: '1080P 蓝光', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(panel.getByRole('button', { name: '480P 标清', exact: true })).toBeVisible()
  const current = panel.getByRole('button', { name: '1080P 蓝光', exact: true })
  await expect(current).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(current).toHaveCSS('border-top-width', '0px')
  await expect(current).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(panel.getByRole('button', { name: '720P 高清' })).toBeFocused()
  await expect(current).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Escape')
  await expect(qualityBtn).toBeFocused()
  await qualityBtn.press('ArrowUp')
  await expect(current).toBeFocused()
  await expect(panel.getByRole('button', { name: /切换片源/ })).toHaveCount(0)
  await panel.getByRole('button', { name: '480P 标清', exact: true }).click()
  await expect(qualityBtn).toHaveText('480P')

  await button('返回').click()
  await button('播放 月影').click()
  await expect(page.locator('video')).toBeAttached()
  await expect(qualityBtn).toHaveText('1080P')
  await qualityBtn.click()
  await expect(panel.getByRole('button', { name: '1080P 蓝光', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
  await expect(panel).toContainText('当前影片仅提供此画质')
  await expect(panel.getByRole('button', { name: /切换片源/ })).toHaveCount(0)
})

test('web 选集合并互补线路的编号并识别完结标记，点击 02 直接播放对应线路', async (t) => {
  const missing = catalog('缺集片源', 'missing', ['01', '03'])
  const backup = catalog('可用片源', 'backup', ['02', '03'])
  backup.episodes[0].name = 'EP 02'
  backup.episodes[1].name = '第03集完结'
  const target = backup.episodes[0].url
  const { page, button, dialog, manifests, playing } = await openSeries(
    t,
    [missing, backup],
    new Map([[target, 1080]]),
  )
  await expect(dialog.locator('.episodes button')).toHaveText(['01', '02', '03'])
  await expect(button('第03集')).toBeVisible()
  await button('第02集').click()
  await expect.poll(() => playing).toEqual([target])
  expect(manifests).toEqual(new Set([target]))
  await button('选集').click()
  const episodes = page.locator('.player-panel[aria-label="选集"]')
  await expect(episodes).not.toContainText(sourceNames)
  await expect(episodes.locator('.episodes button')).toHaveText(['01', '02', '03'])
  await expect(button('第02集')).toHaveAttribute('aria-pressed', 'true')
})

const downloadTitle = '下载测试剧'
const first1080 = 'https://direct.test/01-1080.mp4'
const second1080 = 'https://adaptive.test/02/hd.m3u8'
const third720 = 'https://direct.test/03-720.mp4'

async function openDownloadSeries(t, app) {
  const { page, mountStream } = await openApp(t, app)
  const direct = catalog('主片源', 'direct', ['01', '02', '03'])
  const adaptive = catalog('可用片源', 'adaptive', ['02'])
  const film = show(direct, downloadTitle)
  film.image = poster
  film.lines = [
    { name: '1080p', episodes: [{ name: '第01集', url: first1080 }] },
    {
      name: '720p',
      episodes: direct.episodes.map(({ name }, i) => ({
        name,
        url: 'https://direct.test/0' + (i + 1) + '-720.mp4',
      })),
    },
  ]
  const saved = { ...film, source: { kind: 'cms', name: direct.name, url: direct.url } }
  await seedLibrary(page, { history: [{ film: saved, line: 1, ep: 1, time: 19, duration: 600 }] })
  const results = await searchCatalog(page, mountStream, downloadTitle, [direct, adaptive], (source, number) => ({
    json: number === 1 ? [source === direct ? film : show(adaptive, downloadTitle)] : [],
  }))
  const select = results.getByRole('button', { name: '选集 ' + downloadTitle })
  await expect(select).toBeVisible()
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  if (app === 'desktop') await mockDownloadStreams(page, adaptive.episodes[0].url)
  await select.click()
  const dialog = page.getByRole('dialog', { name: downloadTitle })
  await expect(dialog.getByRole('button', { name: '第02集' })).toHaveAttribute('aria-pressed', 'true')
  return { page, download: dialog.getByRole('button', { name: '下载', exact: true }) }
}

test('web 播放中选集可调整全局连播，Esc 逐层返回', async (t) => {
  const { page } = await openDownloadSeries(t, 'web')
  await page.getByRole('dialog').getByRole('button', { name: '继续观看' }).click()
  const episodes = page.locator('.toolbar').getByRole('button', { name: '选集' })
  await episodes.press('Enter')
  await expect(page.locator('.player-panel').getByRole('button', { name: '第02集' })).toBeFocused()
  const autoNext = page.getByRole('switch', { name: '自动播放下一集' })
  await expect(autoNext).toBeChecked()
  await autoNext.click()
  await expect(autoNext).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(episodes).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.locator('.player')).toHaveCount(0)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(autoNext).toBeVisible()
  await expect(autoNext).not.toBeChecked()
})

test('web 收藏展示续播集数，误删收藏和历史可撤销', async (t) => {
  const { page } = await openDownloadSeries(t, 'web')
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: '收藏', exact: true }).click()
  await page.keyboard.press('Escape')
  const button = (name) => page.getByRole('button', { name, exact: true })
  await button('我的收藏').click()
  const list = page.locator('.personal-list')
  await expect(list).toContainText('继续观看 · 第02集 · 00:19')
  await list.getByRole('button', { name: '取消收藏' }).click()
  await expect(list.locator('.card')).toHaveCount(0)
  await button('撤销').click()
  await expect(list.locator('.card')).toHaveCount(1)
  await button('观看历史').click()
  await list.getByRole('button', { name: '移除' }).click()
  await expect(list.locator('.card')).toHaveCount(0)
  await button('撤销').click()
  await expect(list).toContainText('第02集 · 00:19')
  await button('观看历史').click()
  await expect(page.getByRole('heading', { name: '我的收藏' })).toBeVisible()
})

test('desktop 分集标题与编号合并后，详情、下载和播放使用同一份集单', async (t) => {
  const { page, mountStream } = await openApp(t, 'desktop')
  const source = catalog('分集片源', 'episodes', ['01', '02'])
  const film = show(source, seriesTitle)
  film.lines.push({
    name: '带标题',
    episodes: ['第1集：新疆', '第2集：海南'].map((name, i) => ({ name, url: 'https://titles.test/' + i + '.mp4' })),
  })
  const results = await searchCatalog(page, mountStream, seriesTitle, [source], (_, n) => ({ json: n === 1 ? [film] : [] }))
  await results.getByRole('button', { name: '选集 ' + seriesTitle }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('.episodes button')).toHaveCount(2)
  await dialog.getByRole('button', { name: '下载', exact: true }).click()
  await expect(dialog).toContainText('已选 1 / 2 集')
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: '第02集：海南' }).click()
  await expect(page.locator('.player-top')).toContainText('第02集：海南')
  await page.locator('.toolbar').getByRole('button', { name: '选集' }).click()
  await expect(page.locator('.player-panel .episodes button')).toHaveCount(2)
  await expect(page.getByRole('button', { name: '第02集：海南' })).toHaveAttribute('aria-pressed', 'true')
})

test('web 影片详情不显示桌面下载入口', async (t) => {
  const { download } = await openDownloadSeries(t, 'web')
  await expect(download).toHaveCount(0)
})

test('desktop 下载选集仅在打开时按线路获取全部画质，切换选集不重新加载', async (t) => {
  const { page, button, mountStream } = await openApp(t, 'desktop')
  const numbers = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'))
  const sources = [
    catalog('主片源', 'primary', numbers),
    catalog('备用片源', 'backup', numbers),
    catalog('末集片源', 'finale', ['12']),
  ]
  const results = await searchCatalog(page, mountStream, downloadTitle, sources, (source, number) => ({
    json: number === 1 ? [show(source, downloadTitle)] : [],
  }))
  const select = results.getByRole('button', { name: '选集 ' + downloadTitle })
  await expect(select).toBeVisible()
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  const requests = []
  const dimensions = { 'primary.test': '1280x720', 'backup.test': '854x480', 'finale.test': '1920x1080' }
  await page.route('**/media/index.m3u8?*', (route) => {
    const proxy = new URL(route.request().url())
    const url = new URL(proxy.searchParams.get('url'))
    requests.push(url.hostname)
    return route.fulfill({
      contentType: 'application/vnd.apple.mpegurl',
      body: [
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=' + dimensions[url.hostname],
        proxy.pathname + '?url=' + encodeURIComponent(new URL('level.m3u8', url).href),
      ].join('\n'),
    })
  })
  await select.click()
  const dialog = page.getByRole('dialog', { name: downloadTitle })
  await dialog.getByRole('button', { name: '下载', exact: true }).click()
  const selected = dialog.locator('.episodes button[aria-pressed="true"]')
  await expect(selected).toHaveText(['01'])
  const quality = dialog.getByRole('button', { name: /^720p$/i })
  await expect(quality).toBeVisible()
  await expect(dialog.getByRole('button', { name: /^480p$/i })).toBeVisible()
  await expect(dialog.locator('.spin')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: /^1080p$/i })).toBeVisible()
  const opening = requests.slice()
  const loading = await dialog.evaluateHandle((el) => {
    let seen = false
    const observer = new MutationObserver((records) => {
      for (const row of records)
        for (const node of row.addedNodes)
          if (node instanceof Element && (node.matches('.spin') || node.querySelector('.spin'))) seen = true
    })
    observer.observe(el, { childList: true, subtree: true })
    return () => {
      observer.disconnect()
      return seen
    }
  })
  await quality.click()
  for (const [label, count] of [
    ['第02集', 2],
    ['全选', 12],
    ['取消全选', 0],
    ['第12集', 1],
  ]) {
    await button(label).click()
    await expect(selected).toHaveCount(count)
    await expect(quality).toHaveAttribute('aria-pressed', 'true')
  }
  await expect(selected).toHaveText(['12'])
  const spinner = await loading.evaluate((finish) => finish())
  expect({
    opening: opening.sort(),
    spinner,
    extra: requests.length - opening.length,
  }).toEqual({
    opening: Object.keys(dimensions).sort(),
    spinner: false,
    extra: 0,
  })
})

async function mockDownloadStreams(page, master) {
  await page.route(
    (url) => /\/media(?:\/index\.m3u8)?$/.test(url.pathname),
    (route) => {
      const proxy = new URL(route.request().url())
      const url = proxy.searchParams.get('url')
      const low = new URL('sd.m3u8', master).href
      const contentType = 'application/vnd.apple.mpegurl'
      if (url === master)
        return route.fulfill({
          contentType,
          body: [
            '#EXTM3U',
            '#EXT-X-STREAM-INF:BANDWIDTH=650000,RESOLUTION=854x480',
            proxy.pathname + '?url=' + encodeURIComponent(low),
            '#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1920x1080',
            proxy.pathname + '?url=' + encodeURIComponent(second1080),
          ].join('\n'),
        })
      if (url === second1080 || url === low)
        return route.fulfill({
          contentType,
          body: [
            '#EXTM3U',
            '#EXT-X-TARGETDURATION:6',
            '#EXTINF:6,',
            proxy.pathname.replace('/index.m3u8', '') +
              '?url=' +
              encodeURIComponent(new URL('first.ts', url).href),
            '#EXT-X-ENDLIST',
          ].join('\n'),
        })
      if (!url?.endsWith('.mp4') && !url?.endsWith('.ts')) return route.fulfill({ status: 404 })
      return route.fulfill({
        status: 206,
        headers: { 'Content-Range': 'bytes 0-131071/655360' },
        contentType: url.endsWith('.mp4') ? 'video/mp4' : 'video/mp2t',
        body: Buffer.alloc(131072, 0x47),
      })
    },
  )
}

async function submitSeries(t, failOnce) {
  const { page, download } = await openDownloadSeries(t, 'desktop')
  const posted = []
  const jobs = []
  await page.route('**/downloads', (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const action = request.postDataJSON()
      posted.push(action)
      if (failOnce && action.url === second1080) {
        failOnce = false
        return route.fulfill({ status: 503, body: '队列暂时不可用' })
      }
      const { groupKey, groupTitle, episodeName, quality, poster, url } = action
      const title = [groupTitle, episodeName, quality].filter(Boolean).join(' · ')
      jobs.push({
        id: String(jobs.length),
        groupKey,
        groupTitle,
        episodeName,
        quality,
        poster,
        title,
        url,
        name: title + '.mp4',
        status: 'queued',
        done: 0,
        total: null,
        bytesDone: 0,
        bytesTotal: null,
        error: '',
        createdAt: 1000 + jobs.length,
      })
    }
    return route.fulfill({ json: jobs })
  })
  await download.click()
  const dialog = page.getByRole('dialog')
  const selected = dialog.locator('.episode-list').getByRole('button', { name: /^第\d+集$/, pressed: true })
  const start = dialog.getByRole('button', { name: /开始下载/ })
  await expect(selected).toHaveText(['02'])
  await dialog.getByRole('button', { name: '全选', exact: true }).click()
  await expect(selected).toHaveText(['01', '02', '03'])
  await expect(dialog.getByRole('button', { name: /480p/i })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /720p/i })).toBeVisible()
  await dialog.getByRole('button', { name: /1080p/i }).click()
  expect(posted).toEqual([])
  await start.click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => posted.length).toBe(3)
  return { page, posted, jobs }
}

test('desktop 详情下载合并所有线路画质，逐集选 1080P，缺少时自动降到 720P', async (t) => {
  const { posted } = await submitSeries(t, false)
  for (const [episodeName, quality, url] of [
    ['第01集', '1080P', first1080],
    ['第02集', '1080P', second1080],
    ['第03集', '720P', third720],
  ]) {
    const job = posted.find((item) => item.url === url)
    expect(job).toEqual({
      action: 'add',
      url,
      groupKey: 'work:tv:' + downloadTitle + ':2025',
      groupTitle: downloadTitle,
      episodeName,
      quality,
      poster,
    })
  }
})

test('desktop 详情下载部分入队失败时可在下载管理重试，仅补交失败集', async (t) => {
  const { page, posted, jobs } = await submitSeries(t, true)
  await page.getByRole('button', { name: '下载管理', exact: true }).click()
  const cards = page.locator('.download-group')
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText(downloadTitle)
  await expect(cards.first().locator('img')).toHaveAttribute('src', /poster\.webp&image=1/)
  await page.getByRole('button', { name: '查看 ' + downloadTitle + ' 分集', exact: true }).click()
  const retry = page.getByRole('button', { name: '重试下载', exact: true })
  await expect(retry).toBeVisible()
  await expect(page.locator('.job').filter({ has: retry })).toContainText('第02集')
  expect(jobs.map((job) => job.url).sort()).toEqual([first1080, third720])
  await retry.click()
  await expect.poll(() => jobs.length).toBe(3)
  await expect(retry).toHaveCount(0)
  expect(posted).toHaveLength(4)
  expect(posted[3].url).toBe(second1080)
})

test('desktop 后台校验时不显示空队列，带集名的离线 MP4 直接播放', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  const id = 'a'.repeat(32)
  const gate = Promise.withResolvers()
  await page.route('**/downloads', async (route) => {
    await gate.promise
    await route.fulfill({ json: [{
      id, groupKey: 'series', groupTitle: '本地测试剧', episodeName: '第02集', quality: '720P',
      poster: '', title: '本地测试剧 · 第02集', url: 'https://cdn.test/2.mp4', name: 'episode.mp4',
      status: 'done', done: clip.length, total: clip.length, bytesDone: clip.length,
      bytesTotal: clip.length, error: '', createdAt: 1,
    }] })
  })
  await page.route('**/local/' + id + '/media', (route) => fulfillRangeVideo(route, clip, 'video/mp4'))
  await page.reload()
  try {
    await button('下载管理').click()
    await expect(page.getByText('正在校验下载文件…')).toBeVisible()
    await expect(page.getByText('暂无下载任务')).toHaveCount(0)
  } finally {
    gate.resolve()
  }
  await button('离线播放').click()
  const video = page.locator('video').first()
  await expect.poll(() => video.evaluate((v) => !v.paused && v.currentTime > 0)).toBe(true)
  await expect(video).toHaveAttribute('src', new RegExp('/local/' + id + '/media$'))
})

test('desktop 下载管理按影片归类、展示封面、状态筛选、自然集数钻取与批量分组操作', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const actions = []
  let polls = 0
  let jobs = [
    {
      id: 'z10',
      groupKey: '僵尸校园|2022',
      groupTitle: '僵尸校园',
      episodeName: '第10集',
      quality: '1080P',
      poster,
      title: '僵尸校园 · 第10集 · 1080P',
      url: 'https://cdn.test/z10.m3u8',
      name: 'z10.hls',
      status: 'running',
      done: 45,
      total: 100,
      bytesDone: 45 * 1048576,
      bytesTotal: null,
      error: '',
      createdAt: 2010,
    },
    {
      id: 'z1',
      groupKey: '僵尸校园|2022',
      groupTitle: '僵尸校园',
      episodeName: '第01集',
      quality: '1080P',
      poster,
      title: '僵尸校园 · 第01集 · 1080P',
      url: 'https://cdn.test/z1.m3u8',
      name: 'z1.hls',
      status: 'done',
      done: 100,
      total: 100,
      bytesDone: 104857600,
      bytesTotal: 104857600,
      error: '',
      createdAt: 2001,
    },
    {
      id: 'z2',
      groupKey: '僵尸校园|2022',
      groupTitle: '僵尸校园',
      episodeName: '第02集',
      quality: '720P',
      poster,
      title: '僵尸校园 · 第02集 · 720P',
      url: 'https://cdn.test/z2.m3u8',
      name: 'z2.hls',
      status: 'queued',
      done: 0,
      total: 100,
      bytesDone: 0,
      bytesTotal: null,
      error: '',
      createdAt: 2002,
    },
    {
      id: 's1',
      groupKey: 'movie-orbit',
      groupTitle: '星轨',
      episodeName: '',
      quality: '1080P',
      poster: '',
      title: '星轨 · 1080P',
      url: 'https://cdn.test/orbit.mp4',
      name: 'orbit.mp4',
      status: 'done',
      done: 1073741824,
      total: 1073741824,
      bytesDone: 1073741824,
      bytesTotal: 1073741824,
      error: '',
      createdAt: 1000,
    },
  ]
  await page.route('**/downloads', (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const act = request.postDataJSON()
      actions.push(act)
      if (act.action === 'pause_group') {
        jobs = jobs.map((j) =>
          j.groupKey === act.groupKey && (j.status === 'running' || j.status === 'queued')
            ? { ...j, status: 'paused' }
            : j,
        )
      } else if (act.action === 'resume_group') {
        jobs = jobs.map((j) =>
          j.groupKey === act.groupKey && (j.status === 'paused' || j.status === 'failed')
            ? { ...j, status: 'running' }
            : j,
        )
      } else if (act.action === 'remove_group') {
        jobs = jobs.filter((j) => j.groupKey !== act.groupKey)
      }
    } else {
      polls++
      if (polls > 1) {
        jobs = jobs.map((j) =>
          j.id === 'z10' && j.status === 'running'
            ? { ...j, done: Math.min(99, j.done + 1), bytesDone: j.bytesDone + 2 * 1048576 }
            : j,
        )
      }
    }
    return route.fulfill({ json: jobs })
  })

  await button('下载管理').click()
  const cards = page.locator('.download-group')
  await expect(cards).toHaveCount(2)
  const zombieCard = cards.filter({ hasText: '僵尸校园' })
  const movieCard = cards.filter({ hasText: '星轨' })
  await expect(zombieCard.locator('img')).toHaveAttribute('src', /poster\.webp&image=1/)
  await expect(zombieCard).toContainText('下载中')
  await expect(zombieCard).toContainText('1/3 集')
  await expect(zombieCard).toContainText(/MB\/s/, { timeout: 5000 })
  await expect(zombieCard).not.toContainText('片')
  await expect(movieCard.locator('.fallback')).toBeVisible()
  await expect(movieCard).toContainText('已完成 · 1.00 GB')
  await expect(movieCard).not.toContainText('片')

  await button('已完成 1').click()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('星轨')
  await button('未完成 1').click()
  await expect(cards).toHaveCount(1)
  await expect(cards.first()).toContainText('僵尸校园')
  await button('全部 2').click()
  await expect(cards).toHaveCount(2)

  await zombieCard.getByRole('button', { name: '全部暂停', exact: true }).click()
  await expect(zombieCard).toContainText('已暂停')
  await zombieCard.getByRole('button', { name: '全部继续', exact: true }).click()
  await expect(zombieCard).toContainText('下载中')
  expect(actions).toEqual([
    { action: 'pause_group', groupKey: '僵尸校园|2022' },
    { action: 'resume_group', groupKey: '僵尸校园|2022' },
  ])

  await page.getByRole('button', { name: '查看 僵尸校园 分集', exact: true }).click()
  await expect(button('返回下载管理')).toHaveCount(1)
  await expect(page.getByRole('button', { name: /^返回/ })).toHaveText(['返回下载管理'])
  await expect(button('返回精选')).toHaveCount(0)
  const rows = page.locator('.download-list .job')
  await expect(rows).toHaveCount(3)
  await expect(rows.locator('strong')).toHaveText(['第01集', '第02集', '第10集'])
  await expect(rows.nth(0)).not.toContainText('僵尸校园')
  await expect(rows.nth(0)).toContainText('1080P')
  await expect(rows.nth(0)).toContainText('已完成 · 100.0 MB')
  await expect(rows.nth(1)).toContainText('720P')
  await expect(rows.nth(2)).toContainText(/MB \/ 约 .*MB/)
  await expect(rows.nth(2)).toContainText(/MB\/s/, { timeout: 5000 })
  await expect(page.locator('.library')).not.toContainText('片')

  await page.keyboard.press('Escape')
  await expect(cards).toHaveCount(2)
  await expect(button('返回精选')).toHaveCount(1)
  await expect(button('返回下载管理')).toHaveCount(0)

  await page.getByRole('button', { name: '查看 僵尸校园 分集', exact: true }).click()
  await expect(button('返回下载管理')).toHaveCount(1)
  await button('返回下载管理').click()
  await expect(cards).toHaveCount(2)

  const openFilm = movieCard.getByRole('button', { name: '查看 星轨 下载详情' })
  await openFilm.press('Enter')
  await expect(page.getByRole('heading', { name: '星轨' })).toBeFocused()
  await expect(button('离线播放')).toHaveCount(1)
  await expect(button('移除记录')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(openFilm).toBeFocused()
  await movieCard.getByRole('button', { name: '删除整部', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '删除整部下载' })
  await expect(confirm).toContainText('星轨')
  await confirm.getByRole('button', { name: '确认删除', exact: true }).click()
  await expect(cards).toHaveCount(1)
  expect(actions.at(-1)).toEqual({ action: 'remove_group', groupKey: 'movie-orbit' })
})

test('desktop 播放器内下载携带完整影片分组与封面元数据', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const posted = []
  await page.route('**/downloads', (route) => {
    if (route.request().method() === 'POST') posted.push(route.request().postDataJSON())
    return route.fulfill({ json: [] })
  })
  await openAnime(button)
  await button('播放 星轨').click()
  await expect(page.locator('video')).toBeAttached()
  await page.getByRole('button', { name: '下载当前视频', exact: true }).click()
  await expect.poll(() => posted.length).toBe(1)
  expect(posted[0]).toEqual({
    action: 'add',
    url: 'https://video.test/orbit-' + posted[0].quality.slice(0, -1) + '.mp4',
    groupKey: groupId(multiQualityFilm),
    groupTitle: '星轨',
    episodeName: '',
    quality: expect.stringMatching(/^\d+P$/),
    poster,
  })
})

test('desktop 设置菜单对齐触发器，悬停、键盘浏览和已选值彼此独立', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.setViewportSize({ width: 1320, height: 860 })
  await button('设置').click()
  const back = button('返回精选')
  await back.hover()
  await expect(back).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(back.locator('svg')).toHaveCSS('translate', 'none')
  const speed = page.getByRole('combobox', { name: '默认倍速' })
  const tasks = page.getByRole('combobox', { name: '同时下载' })
  for (const control of [speed, tasks]) {
    await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(control).toHaveCSS('box-shadow', 'none')
    const value = await control.locator('span').boundingBox()
    const arrow = await control.locator('svg').boundingBox()
    expect(arrow.x - value.x - value.width).toBeLessThanOrEqual(8)
  }
  await page.getByText('同时下载任务数', { exact: true }).click()
  await expect(page.getByRole('listbox', { name: '同时下载' })).toBeVisible()
  await page.getByText('同时下载任务数', { exact: true }).click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await page.getByText('默认倍速', { exact: true }).click()
  const list = page.getByRole('listbox', { name: '默认倍速' })
  const selected = list.getByRole('option', { name: '1×', exact: true })
  const other = list.getByRole('option', { name: '1.5×', exact: true })
  await expect(list).toBeVisible()
  const trigger = await speed.boundingBox()
  const popup = page.locator('.kuri-select-content')
  await expect.poll(async () => Math.abs((await popup.boundingBox()).width - trigger.width)).toBeLessThan(1)
  expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
  await other.hover()
  await expect(selected).toHaveAttribute('aria-selected', 'true')
  await expect(selected).toHaveCSS('box-shadow', 'none')
  await expect(selected).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(other).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.keyboard.press('End')
  await expect(other).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.mouse.move(0, 0)
  await expect(list.getByRole('option', { name: '3×', exact: true })).toHaveAttribute('data-highlighted', 'keyboard')
  await expect(speed).toHaveText('1×')
  await page.keyboard.press('Escape')
  await expect(speed).toBeFocused()
  await speed.press('Enter')
  await expect(list).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.getByRole('switch', { name: '自动播放下一集' })).toBeFocused()
})

test('web 偏好设置显示当前倍速，隐藏桌面下载设置', async (t) => {
  const { page, button } = await openApp(t)
  await button('设置').click()
  await expect(page.getByRole('combobox', { name: '同时下载' })).toHaveCount(0)
  const speed = page.getByRole('combobox', { name: '默认倍速', exact: true })
  await expect(speed).toHaveText('1×')
  await chooseSelect(page, speed, '1.25×')
  await expect(speed).toHaveText('1.25×')
  await page.goto(new URL('/', page.url()).href)
  await button('设置').click()
  await expect(speed).toHaveText('1.25×')
})

test('desktop 同时下载默认 3 个，刷新后恢复成功设置，失败值不覆盖偏好', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const posted = []
  const saved = { action: 'concurrency', limit: 6 }
  await page.route('**/downloads', (route) => {
    const request = route.request()
    if (request.method() === 'POST') {
      const action = request.postDataJSON()
      posted.push(action)
      if (action.limit === 8) return route.fulfill({ status: 503, body: '并发设置失败' })
    }
    return route.fulfill({ json: [] })
  })
  const selected = page.getByRole('combobox', { name: '同时下载', exact: true })
  const restore = async () => {
    posted.length = 0
    await page.reload()
    await button('设置').click()
    await expect.poll(() => posted).toEqual([saved])
    await expect(selected).toHaveText('6 个任务')
  }
  await button('下载管理').click()
  await expect(page.getByText('同时下载', { exact: true })).toHaveCount(0)
  await button('设置').click()
  await selected.click()
  await expect(page.getByRole('listbox').getByRole('option')).toHaveText([
    ...Array.from({ length: 8 }, (_, i) => i + 1 + ' 个任务'),
    '无限制',
  ])
  await page.keyboard.press('Escape')
  await expect(selected).toHaveText('3 个任务')
  posted.length = 0
  await chooseSelect(page, selected, '6 个任务')
  await expect.poll(() => posted).toEqual([saved])
  await expect(selected).toHaveText('6 个任务')
  await restore()
  await chooseSelect(page, selected, '8 个任务')
  await expect(page.getByRole('status').filter({ hasText: '并发设置失败' })).toBeVisible()
  expect(posted).toEqual([saved, { action: 'concurrency', limit: 8 }])
  await expect(selected).toHaveText('6 个任务')
  await restore()
})

test('desktop 批量下载按并发数同时准备各集，慢集不中断其他任务补位', async (t) => {
  const { page, button, mountStream } = await openApp(t, 'desktop')
  const numbers = Array.from({ length: 9 }, (_, i) => String(i + 1).padStart(2, '0'))
  const source = catalog('下载源', 'direct', numbers)
  for (const ep of source.episodes) ep.url = ep.url.replace('index.m3u8', 'video.mp4')
  const posted = []
  await page.route('**/downloads', (route) => {
    if (route.request().method() === 'POST') {
      const action = route.request().postDataJSON()
      if (action.action === 'add') posted.push(action.url)
    }
    return route.fulfill({ json: [] })
  })
  await button('设置').click()
  const limit = page.getByRole('combobox', { name: '同时下载', exact: true })
  await chooseSelect(page, limit, '8 个任务')
  await expect(limit).toHaveText('8 个任务')
  const results = await searchCatalog(page, mountStream, downloadTitle, [source], (_, number) => ({
    json: number === 1 ? [show(source, downloadTitle)] : [],
  }))
  const waiting = Promise.withResolvers()
  const releaseOne = Promise.withResolvers()
  const requests = new Set()
  await page.route('**/media?*', async (route) => {
    const url = new URL(route.request().url()).searchParams.get('url')
    requests.add(url)
    await (url === source.episodes[1].url ? releaseOne.promise : waiting.promise)
    await route.fulfill({ status: 206, contentType: 'video/mp4', body: Buffer.alloc(4096) })
  })
  await results.getByRole('button', { name: '选集 ' + downloadTitle }).click()
  await button('下载').click()
  await button('全选').click()
  await page.getByRole('button', { name: /开始下载/ }).click()
  try {
    await expect.poll(() => requests.size, { timeout: 2000 }).toBe(8)
    expect(posted).toHaveLength(0)
    releaseOne.resolve()
    await expect.poll(() => requests.size, { timeout: 1500 }).toBe(9)
    expect(posted).toEqual([source.episodes[1].url])
  } finally {
    releaseOne.resolve()
    waiting.resolve()
  }
  await expect.poll(() => posted.slice().sort()).toEqual(source.episodes.map((ep) => ep.url))
})

test('web 同剧后到片源提供完整上映日期时，卡片与详情均补全日期', async (t) => {
  const { page, mountStream } = await openApp(t)
  const title = '首映测试剧'
  const releaseDate = '2022-01-28'
  const yearOnly = catalog('年份源', 'year')
  const dated = catalog('日期源', 'dated')
  const gate = Promise.withResolvers()
  const results = await searchCatalog(page, mountStream, title, [yearOnly, dated], async (source, number) => {
    if (number > 1) return { json: [] }
    const film = { ...show(source, title), year: '2022' }
    if (source === dated) {
      await gate.promise
      film.releaseDate = releaseDate
    }
    return { json: [film] }
  })
  const card = results.locator('.card')
  try {
    await expect(card).toContainText('2022')
    await expect(card).not.toContainText(releaseDate)
  } finally {
    gate.resolve()
  }
  await expect(results).not.toHaveAttribute('aria-busy', 'true')
  await expect(card).toHaveCount(1)
  await expect(card).toContainText(releaseDate)
  await card.getByRole('button', { name: '选集 ' + title }).click()
  await expect(page.getByRole('dialog', { name: title })).toContainText(releaseDate)
})

test('web 影片卡片心形收藏与左上角详情图标悬停不显示气泡，保留读屏名称与交互', async (t) => {
  const { page, button } = await openApp(t)
  await openAnime(button)
  const card = page.locator('.card').first()
  const heart = card.locator('.card-action')
  const info = card.locator('.card-info')
  await expect(heart).toHaveAttribute('aria-label', '收藏')
  await expect(heart).toHaveAttribute('aria-pressed', 'false')
  await heart.hover()
  expect(await heart.getAttribute('data-tip')).toBeNull()
  expect(await heart.getAttribute('title')).toBeNull()
  await heart.click()
  await expect(heart).toHaveAttribute('aria-label', '取消收藏')
  await expect(heart).toHaveAttribute('aria-pressed', 'true')
  await heart.hover()
  expect(await heart.getAttribute('data-tip')).toBeNull()
  expect(await heart.getAttribute('title')).toBeNull()

  await expect(info).toHaveAttribute('aria-label', /^详情 /)
  await info.hover()
  expect(await info.getAttribute('data-tip')).toBeNull()
  expect(await info.getAttribute('title')).toBeNull()
  await info.click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('web 搜索骨架与待加载海报共用扫光，图片就绪后停止', async (t) => {
  const { page, mountStream } = await openApp(t)
  const source = catalog('搜索测试源', 'poster')
  const search = Promise.withResolvers()
  const image = Promise.withResolvers()
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.route('**/api/media?*', async (route) => {
    await image.promise
    await route.continue()
  })
  try {
    const results = await searchCatalog(page, mountStream, '晴天', [source], async () => {
      await search.promise
      return { json: [{ ...show(source, '晴天'), image: poster }] }
    })
    const loading = results.locator('.skeleton .cover').first()
    await expect(loading).toHaveCSS('animation-name', 'skeleton-sweep')
    const box = await loading.boundingBox()
    search.resolve()
    const cover = results.locator('.card .cover')
    await expect(cover.locator('img')).toBeAttached()
    await expect(cover).toHaveCSS('animation-name', 'skeleton-sweep')
    expect(await cover.boundingBox()).toEqual(box)
    image.resolve()
    await expect(cover.locator('img[data-loaded]')).toBeVisible()
    await expect(cover).toHaveCSS('animation-name', 'none')
  } finally {
    search.resolve()
    image.resolve()
  }
})

test('web 直播骨架随窗口宽度铺满，与实际频道卡片对齐', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  const gate = Promise.withResolvers()
  const source = { name: '直播测试源', kind: 'm3u', url: 'https://live.test/list.m3u', enabled: true }
  await seedLibrary(page, { sources: [source] })
  await page.reload()
  const films = Array.from({ length: 50 }, (_, i) => ({
    ...show(catalog('直播测试源', 'live'), '频道' + i),
    genre: '央视',
  }))
  await mountStream(async ({ queries }, emit) => {
    if (queries[0]?.url !== source.url) return
    await gate.promise
    emit('batch', { index: 0, kind: source.kind, url: source.url, films })
  })
  const measure = async () => {
    const layouts = []
    for (const width of [2560, 1320, 390]) {
      await page.setViewportSize({ width, height: 900 })
      layouts.push(await page.locator('.card-grid.live').first().evaluate((grid) => {
        const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
        return Array.from(grid.querySelectorAll('.face')).slice(0, columns).map((face) => {
          const { x, y, width, height } = face.getBoundingClientRect()
          return [x, y, width, height]
        })
      }))
    }
    return layouts
  }
  let loading
  try {
    await button('直播').click()
    await expect(page.locator('.skeleton.live')).toBeVisible()
    loading = await measure()
  } finally {
    gate.resolve()
  }
  await expect(page.locator('.live .card').first()).toBeVisible()
  expect(await measure()).toEqual(loading)
})

test('desktop 频道骨架与前两排海报对齐，迟到的高分结果不抢走焦点', async (t) => {
  const { page, button, mountStream } = await openApp(t, 'desktop')
  await page.setViewportSize({ width: 1320, height: 860 })
  const start = Promise.withResolvers()
  const release = Promise.withResolvers()
  const film = (title, rating) => ({
    ...singleQualityFilm,
    key: title,
    title,
    rating,
    genre: '剧情片',
    canonical: { ...singleQualityFilm.canonical, primaryKind: 'movie', normTitle: title },
  })
  const early = Array.from('甲乙丙丁戊己庚辛壬癸子丑', (name, i) => film('影片' + name, 6 + i / 10))
  const late = film('迟到的高分电影', 9)
  await mountStream(async ({ queries }, emit) => {
    if (queries.length < 4 || queries[0].page > 1) return
    await start.promise
    const total = queries.length
    const groups = fixtureGroups(early)
    emit('batch', { index: 0, kind: 'cms', url: queries[0].url, films: early })
    emit('groups', { groups, completed: 1, total, final: false })
    await release.promise
    queries.slice(1).forEach(({ kind, url }, i) =>
      emit('batch', { index: i + 1, kind, url, films: i === 0 ? [late] : [] }),
    )
    emit('groups', { groups: [...fixtureGroups([late]), ...groups.reverse()], completed: total, total, final: true })
  })
  const movies = page.getByRole('region', { name: '电影', exact: true })
  const boxes = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return [x, y, width, height]
  }))
  try {
    await button('电影').click()
    const skeleton = movies.locator('.skeleton')
    await expect(skeleton).toBeVisible()
    const rects = await boxes(skeleton.locator('.cover'))
    expect(rects).toHaveLength(12)
    start.resolve()
    await expect(movies.locator('.card')).toHaveCount(12)
    expect(await boxes(movies.locator('.card .cover'))).toEqual(rects)
    await button('高分好评').click()
    const first = button('播放 影片丑')
    await expect(movies.locator('.card-name').first()).toHaveText('影片丑')
    await first.hover()
    await first.focus()
    const position = await first.boundingBox()
    release.resolve()
    await expect(button('播放 迟到的高分电影')).toHaveCount(1)
    await expect(first).toBeFocused()
    expect(await first.evaluate((el) => el.matches(':hover'))).toBe(true)
    expect(await first.boundingBox()).toEqual(position)
    await button('综合').click()
    await button('高分好评').click()
    await expect(movies.locator('.card-name').first()).toHaveText(late.title)
  } finally {
    start.resolve()
    release.resolve()
  }
})


test('web 频道切换与批次加载期间筛选区 0px 跳动，窄屏单行锁定且展开收起稳定', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  await page.setViewportSize({ width: 880, height: 600 })
  const gate = Promise.withResolvers()
  await mountStream(async (payload, emit) => {
    await gate.promise
    emit('batch', {
      index: 0,
      kind: 'cms',
      url: payload.queries[0].url,
      films: [
        {
          key: 'm1',
          title: '星际迷航',
          year: '2024',
          genre: '科幻',
          area: '美国',
          tags: '科幻,冒险',
          image: poster,
          summary: '',
          note: 'HD',
          lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://v.test/1.m3u8' }] }],
        },
      ],
    })
  })

  await button('电影').click()
  const filters = page.locator('.catalog-filters')
  await expect(filters).toBeVisible()
  await expect(filters.getByRole('group', { name: '排序' })).toBeVisible()
  await expect(filters.getByRole('group', { name: '类型' })).toBeVisible()
  await expect(filters.getByRole('group', { name: '地区' })).toBeVisible()
  await expect(filters.getByRole('group', { name: '年份' })).toBeVisible()

  const measure = () =>
    filters.evaluate((el) => ({
      height: Math.round(el.getBoundingClientRect().height),
      overflow: el.scrollWidth > el.clientWidth,
      rowHeights: [...el.querySelectorAll('.filter-row')].map((row) =>
        Math.round(row.getBoundingClientRect().height),
      ),
    }))

  const beforeLoad = await measure()
  expect(beforeLoad.overflow).toBe(false)
  expect(beforeLoad.rowHeights).toEqual([32, 32, 32])

  gate.resolve()
  await expect(page.locator('.card-name')).toContainText(['星际迷航'])
  const afterLoad = await measure()
  expect(afterLoad).toEqual(beforeLoad)

  const expandYear = filters.getByRole('button', { name: '更多年份' })
  await expect(expandYear).toBeVisible()
  await expandYear.click()
  const expanded = await measure()
  expect(expanded.height).toBeGreaterThan(beforeLoad.height)
  await filters.getByRole('button', { name: '收起年份' }).click()
  expect(await measure()).toEqual(beforeLoad)

  for (const [channel, expectedGroups] of [
    ['电视剧', ['排序', '地区', '题材', '年份', '进度']],
    ['短剧', ['排序', '题材', '形态', '年份']],
    ['动漫', ['排序', '分类', '题材', '年份', '进度']],
    ['综艺', ['排序', '地区', '类型', '年份']],
    ['纪录片', ['排序', '地区', '主题', '年份']],
  ]) {
    await button(channel).click()
    for (const label of expectedGroups) {
      await expect(filters.getByRole('group', { name: label })).toBeVisible()
    }
    const snap = await measure()
    expect(snap.overflow).toBe(false)
    expect(snap.rowHeights.every((h) => h === 32)).toBe(true)
  }
})

test('web 搜索页专业分类 Tab、轻筛选与 SSE 首屏冻结防点击劫持胶囊', async (t) => {
  const { page, mountStream } = await openApp(t)
  const gate = Promise.withResolvers()
  const fastSource = { name: '快源', kind: 'cms', url: 'https://fast-sse.test/api' }
  const slowSource = { name: '慢源', kind: 'cms', url: 'https://slow-sse.test/api' }
  await seedLibrary(page, {
    sources: [
      { ...fastSource, enabled: true },
      { ...slowSource, enabled: true },
    ],
  })
  await page.reload()

  const recapMember = {
    key: 'r1',
    title: '三分钟看完功夫',
    year: '2024',
    genre: '解说',
    area: '内地',
    image: poster,
    summary: '',
    note: 'HD',
    lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://fast-sse.test/r1.m3u8' }] }],
    source: fastSource,
    canonical: {
      contentClass: 'recap',
      primaryKind: 'movie',
      secondaryKinds: [],
      confidence: 'high',
      genres: ['喜剧'],
      regions: ['内地'],
      year: 2024,
      normTitle: '三分钟看完功夫',
    },
  }
  const sportsMember = {
    key: 'sp1',
    title: '功夫足球集锦',
    year: '2023',
    genre: '体育',
    area: '中国香港',
    image: poster,
    summary: '',
    note: 'HD',
    lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://fast-sse.test/sp1.m3u8' }] }],
    source: fastSource,
    canonical: {
      contentClass: 'sports',
      primaryKind: 'other',
      secondaryKinds: [],
      confidence: 'high',
      genres: ['体育'],
      regions: ['中国香港'],
      year: 2023,
      normTitle: '功夫足球集锦',
    },
  }
  const movieMember = {
    key: 'mv1',
    douban: '1291543',
    rating: 8.8,
    title: '功夫',
    year: '2004',
    releaseDate: '2004-12-23',
    genre: '动作',
    area: '中国香港',
    image: poster,
    summary: '',
    note: 'HD中字',
    lines: [{ name: '蓝光', episodes: [{ name: '正片', url: 'https://slow-sse.test/mv1.m3u8' }] }],
    source: slowSource,
    canonical: {
      contentClass: 'feature',
      primaryKind: 'movie',
      secondaryKinds: [],
      confidence: 'high',
      genres: ['动作', '喜剧'],
      regions: ['中国香港'],
      year: 2004,
      normTitle: '功夫',
    },
  }

  const firstWave = [
    {
      id: 'work:recap:三分钟看完功夫:2024',
      canonical: recapMember.canonical,
      independentSources: 1,
      score: 300,
      members: [recapMember],
    },
    {
      id: 'work:sports:功夫足球集锦:2023',
      canonical: sportsMember.canonical,
      independentSources: 1,
      score: 260,
      members: [sportsMember],
    },
  ]
  const secondWave = [
    {
      id: 'douban:1291543',
      canonical: movieMember.canonical,
      independentSources: 1,
      rating: 8.8,
      releaseDate: '2004-12-23',
      score: 1680,
      members: [movieMember],
    },
    ...firstWave,
  ]

  await mountStream(async ({ queries }, emit) => {
    const fast = queries.findIndex((q) => q.url === fastSource.url)
    const slow = queries.findIndex((q) => q.url === slowSource.url)
    if (fast < 0 || slow < 0) return
    const total = queries.length
    emit('batch', { index: fast, kind: 'cms', url: fastSource.url, films: [recapMember, sportsMember] })
    emit('groups', { groups: firstWave, completed: 1, total, final: false })
    await gate.promise
    queries.forEach((q, index) => {
      if (index !== fast) emit('batch', { index, kind: q.kind, url: q.url, films: index === slow ? [movieMember] : [] })
    })
    emit('groups', { groups: secondWave, completed: total, total, final: true })
  })

  const input = page.getByLabel('搜索影片', { exact: true })
  await input.fill('功夫')
  await input.press('Enter')

  const results = page.getByRole('region', { name: '搜索', exact: true })
  const names = results.locator('.card-name')
  try {
    await expect(names).toHaveText(['三分钟看完功夫', '功夫足球集锦'])
    const firstCard = results.locator('.card').first()
    await firstCard.hover()
    const beforeBox = await firstCard.boundingBox()
    gate.resolve()

    const pill = results.getByRole('button', { name: /发现 1 条更相关结果 · 更新排序/ })
    await expect(pill).toBeVisible()
    await expect(names).toHaveText(['三分钟看完功夫', '功夫足球集锦', '功夫'])
    const afterBox = await results.locator('.card').first().boundingBox()
    expect(Math.round(afterBox.y - beforeBox.y)).toBe(0)
    expect(Math.round(afterBox.x - beforeBox.x)).toBe(0)

    await expect(results.getByRole('tab', { name: /全部\s*3/ })).toBeVisible()
    await expect(results.getByRole('tab', { name: /电影\s*1/ })).toBeVisible()
    await expect(results.getByRole('tab', { name: /体育\s*1/ })).toBeVisible()
    await expect(results.getByRole('tab', { name: /解说\/预告\s*1/ })).toBeVisible()

    await pill.click()
    await expect(pill).toHaveCount(0)
    await expect(names).toHaveText(['功夫', '三分钟看完功夫', '功夫足球集锦'])

    await results.getByRole('tab', { name: /电影\s*1/ }).click()
    await expect(names).toHaveText(['功夫'])

    await chooseSelect(page, results.getByRole('combobox', { name: '筛选地区' }), '内地')
    await expect(results.getByText('没有匹配的内容')).toBeVisible()
    await results.getByRole('button', { name: '重置', exact: true }).click()
    await expect(names).toHaveText(['功夫', '三分钟看完功夫', '功夫足球集锦'])
  } finally {
    gate.resolve()
  }
})

test('web 频道次级筛选自动翻页铺满首屏并无缝滚动加载，连续 4 页空则熔断', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  await page.setViewportSize({ width: 1280, height: 700 })
  const requestedPages = []
  let inMoviePage = false
  await mountStream((payload, emit) => {
    const first = payload.queries[0]
    if (inMoviePage) requestedPages.push(first.page)
    payload.queries.forEach((q, index) => {
      if (index > 0 || q.page > 16) {
        emit('batch', { index, kind: q.kind, url: q.url, films: [] })
        return
      }
      const filler =
        q.page === 1
          ? Array.from({ length: 18 }, (_, i) => ({
              key: `us-${i}`,
              title: `欧美动作片 ${i + 1}`,
              year: '2024',
              genre: '动作',
              area: '美国',
              image: poster,
              summary: '',
              note: 'HD',
              lines: [{ name: '高清', episodes: [{ name: '正片', url: `https://us.test/${i}.m3u8` }] }],
              canonical: {
                contentClass: 'feature',
                primaryKind: 'movie',
                secondaryKinds: [],
                confidence: 'high',
                genres: ['动作'],
                regions: ['美国'],
                year: 2024,
                normTitle: `欧美动作片${i + 1}`,
              },
            }))
          : []
      const jp = [1, 2, 3, 4].map((offset) => ({
        key: `jp-${q.page}-${offset}`,
        title: `日本电影 ${q.page}-${offset}`,
        year: '2024',
        genre: '剧情',
        area: '日本',
        image: poster,
        summary: '',
        note: 'HD',
        lines: [{ name: '高清', episodes: [{ name: '正片', url: `https://jp.test/${q.page}-${offset}.m3u8` }] }],
        canonical: {
          contentClass: 'feature',
          primaryKind: 'movie',
          secondaryKinds: [],
          confidence: 'high',
          genres: ['剧情'],
          regions: ['日本'],
          year: 2024,
          normTitle: `日本电影${q.page}-${offset}`,
        },
      }))
      const kr =
        q.page === 1
          ? [
              {
                key: 'kr-1',
                title: '稀疏韩国电影 1',
                year: '2024',
                genre: '剧情',
                area: '韩国',
                image: poster,
                summary: '',
                note: 'HD',
                lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://kr.test/1.m3u8' }] }],
                canonical: {
                  contentClass: 'feature',
                  primaryKind: 'movie',
                  secondaryKinds: [],
                  confidence: 'high',
                  genres: ['剧情'],
                  regions: ['韩国'],
                  year: 2024,
                  normTitle: '稀疏韩国电影1',
                },
              },
            ]
          : []
      emit('batch', { index, kind: q.kind, url: q.url, films: [...filler, ...jp, ...kr] })
    })
  })

  await button('电影').click()
  await expect(page.locator('.catalog-filters')).toBeVisible()
  inMoviePage = true
  await page
    .locator('.catalog-filters')
    .getByRole('group', { name: '类型' })
    .getByRole('button', { name: '剧情', exact: true })
    .click()
  await expect(page.locator('.card')).toHaveCount(23)
  await page
    .locator('.catalog-filters')
    .getByRole('group', { name: '地区' })
    .getByRole('button', { name: '日本', exact: true })
    .click()

  await expect(page.locator('.card')).toHaveCount(20)
  await expect(page.getByRole('button', { name: '继续翻页查找更多' })).toHaveCount(0)
  expect(requestedPages).toEqual([1, 2, 3, 4, 5])

  const scroller = page.locator('.scroll:not(.overlay-page)')
  await scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight - el.clientHeight - 200))
  await expect.poll(() => page.locator('.card').count()).toBeGreaterThanOrEqual(24)
  await scroller.evaluate((el) => el.scrollTo(0, 0))
  await page.waitForTimeout(150)

  const beforeKrPages = requestedPages.length
  await page
    .locator('.catalog-filters')
    .getByRole('group', { name: '地区' })
    .getByRole('button', { name: '韩国', exact: true })
    .click()
  await expect(page.locator('.card')).toHaveCount(1)
  await expect.poll(() => requestedPages.length - beforeKrPages).toBe(4)
  await page.waitForTimeout(250)
  expect(requestedPages.length - beforeKrPages).toBe(4)
})

test('web 自定义 CMS 源自动探测 SourceTaxonomy 后可直接参与频道浏览', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  const customUrl = 'https://my-custom-cms.test/api.php/provide/vod/'
  const probed = []
  const streamCategories = []

  await page.route('**/sources/probe', (route) => {
    const body = route.request().postDataJSON()
    probed.push(body.url)
    return route.fulfill({
      json: {
        url: body.url,
        probedAt: Math.floor(Date.now() / 1000),
        categories: { 悬疑: [88] },
        parents: { 电影: 1 },
        childrenByParent: { '1': [88] },
      },
    })
  })

  await seedLibrary(page, {
    sources: [{ name: '私有片源', kind: 'cms', url: customUrl, enabled: true }],
  })
  await page.reload()

  await mountStream((payload, emit) => {
    for (const q of payload.queries) streamCategories.push({ url: q.url, category: q.category })
    payload.queries.forEach((q, index) => {
      const films =
        q.url === customUrl && q.category === 88
          ? [
              {
                key: 'c1',
                title: '私有悬疑佳片',
                year: '2025',
                genre: '悬疑',
                area: '内地',
                image: poster,
                summary: '',
                note: 'HD',
                lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://my-custom-cms.test/1.m3u8' }] }],
              },
            ]
          : []
      emit('batch', { index, kind: q.kind, url: q.url, category: q.category ?? undefined, films })
    })
  })

  await button('电影').click()
  await page.locator('.catalog-filters').getByRole('group', { name: '类型' }).getByRole('button', { name: '悬疑', exact: true }).click()
  await expect(page.locator('.card-name')).toContainText(['私有悬疑佳片'])
  expect(probed).toContain(customUrl)
  expect(streamCategories.some((c) => c.url === customUrl && c.category === 88)).toBe(true)
})

async function expectCenteredPick(cards) {
  await expect.poll(() => cards.evaluateAll((items) => {
    const active = items.find((item) => item.getAttribute('aria-pressed') === 'true')
    const rail = active.parentElement.getBoundingClientRect()
    const card = active.getBoundingClientRect()
    return Math.abs(card.left + card.width / 2 - rail.left - rail.width / 2)
  })).toBeLessThanOrEqual(1)
}

test('desktop 精选简介仅在实际截断时显示更多，切换影片与缩放后重新判断', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.setViewportSize({ width: 1320, height: 860 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.waitForLoadState('networkidle')
  const short = '一个事业失败的派对发起人被迫照顾一个他此前根本不知道自己有的儿子，人生面临大转折。'
  const medium = short + '父子俩开始学习如何一起生活。'
  const charts = [short, medium, medium.repeat(2)].map((summary, i) => ({
    title: ['夜店小子', '父子日记', '旅途故事'][i],
    id: String(37641001 + i),
    rate: 7.7,
    summary,
  }))
  await page.route('**/charts/tv', (route) => route.fulfill({ json: [] }))
  await page.route('**/charts/movie', (route) => route.fulfill({ json: charts }))
  await page.route('**/search', (route) => {
    const row = charts.find(({ title }) => title === route.request().postDataJSON().query)
    const film = row && {
      ...singleQualityFilm,
      canonical: undefined,
      key: row.id,
      douban: row.id,
      title: row.title,
      genre: '喜剧片',
      year: '2026',
      summary: row.summary,
      director: '陈导',
      cast: '周衡 沈宁',
    }
    return route.fulfill({ json: film ? [film] : [] })
  })
  await page.reload()
  const text = page.locator('.hero-summary p')
  const more = button('展开完整简介')
  await expect(text).toHaveText(short)
  await expect(more).toHaveCount(0)
  await expect(page.locator('.hero-summary')).not.toContainText('更多')
  await button('推荐 旅途故事').click()
  await expect(more).toBeVisible()
  await button('推荐 夜店小子').click()
  await expect(more).toHaveCount(0)
  await button('推荐 父子日记').click()
  await expect(text).toHaveText(medium)
  await expect(more).toHaveCount(0)
  for (const width of [880, 1320, 880, 1320]) {
    await page.setViewportSize({ width, height: 860 })
    await expect(more).toHaveCount(width === 880 ? 1 : 0)
  }
})

async function openFeatured(page, inspectLoading) {
  const source = catalog('精选测试源', 'featured')
  const tvCharts = Array.from({ length: 6 }, (_, i) => ({
    id: String(100001 + i),
    title: '精选剧集' + (i + 1),
    rate: Number((8.1 + i * 0.1).toFixed(1)),
  }))
  const movieCharts = Array.from({ length: 6 }, (_, i) => ({
    id: String(200001 + i),
    title: '精选电影' + (i + 1),
    rate: Number((8.3 + i * 0.1).toFixed(1)),
  }))
  const fullMovieSummary =
    '这是一段用于检验首页精选推荐两行截断展开能力的超长完整剧情简介，讲述两位跨越城市与四季的旅人在迷雾重重的铁道沿线追寻失落胶片与旧日记忆的动人故事，最终在黎明前解开彼此心结并重返海岸灯塔。'
  const byTitle = new Map([
    ...tvCharts.map((row) => [
      row.title,
      {
        key: row.id,
        douban: row.id,
        title: row.title,
        year: '2026',
        genre: '国产剧',
        area: '中国大陆',
        cast: '林青 顾远',
        summary: '一部横跨南北山川与四代人物命运的长篇剧集简介，包含丰富的群像线索与情感交织，在两行之后被柔和截断并支持原地展开查看完整内容。',
        image: poster,
        backdrop,
        note: '更新至24集',
        lines: [{ name: '高清', episodes: source.episodes }],
      },
    ]),
    ...movieCharts.map((row) => [
      row.title,
      {
        key: row.id,
        douban: row.id,
        title: row.title,
        year: '2026',
        genre: '剧情片',
        area: '中国大陆',
        director: '陈导',
        cast: '周衡 沈宁',
        summary: fullMovieSummary,
        image: poster,
        note: 'HD',
        lines: [{ name: '高清', episodes: [{ name: '正片', url: source.episodes[0].url }] }],
      },
    ]),
  ])

  await seedLibrary(page, { sources: [{ name: source.name, kind: 'cms', url: source.url, enabled: true }] })
  const gate = Promise.withResolvers()
  await page.route('**/charts/{tv,movie}', async (route) => {
    await gate.promise
    await route.fulfill({ json: route.request().url().endsWith('/tv') ? tvCharts : movieCharts })
  })
  await page.route('**/search', (route) => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { query } = route.request().postDataJSON()
    const hit = byTitle.get(query)
    return route.fulfill({ json: hit ? [hit] : [] })
  })

  await page.clock.install()
  await page.reload()
  try {
    await inspectLoading?.()
  } finally {
    gate.resolve()
  }

  await expect(page.locator('.thumbs button')).toHaveCount(12)
  return { tvCharts, movieCharts, byTitle, fullMovieSummary }
}

test('web 精选标题、操作和缩略图共享扫光，减少动态效果时保持静止', async (t) => {
  const { page } = await openApp(t)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await openFeatured(page, async () => {
    const hero = page.locator('.hero-skeleton')
    await expect(hero).toBeVisible()
    const animations = () => hero.evaluate((root) => [
      getComputedStyle(root.querySelector('.hero-heading'), '::before'),
      getComputedStyle(root.querySelector('.primary')),
      getComputedStyle(root.querySelector('.thumbs span'), '::before'),
    ].map((style) => style.animationName))
    expect(await animations()).toEqual(Array(3).fill('skeleton-sweep'))
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await expect.poll(animations).toEqual(Array(3).fill('none'))
  })
})

test('desktop 精选骨架与推荐内容和继续观看的位置对齐', async (t) => {
  const { page } = await openApp(t, 'desktop')
  await seedLibrary(page, { history: [{ film: singleQualityFilm, line: 0, ep: 0, time: 122, duration: 420 }] })
  const sizes = [[1320, 860], [880, 600], [390, 844]]
  const measure = async () => {
    const layouts = []
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height })
      layouts.push(await page.evaluate(() => {
        const rect = (selector) => {
          const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect()
          return [x, y, width, height]
        }
        return {
          title: rect('.hero .film-title'),
          facts: rect('.hero .facts'),
          summary: rect('.hero-summary'),
          play: rect('.hero-actions .primary'),
          favorite: rect('.hero-actions .secondary'),
          rail: rect('.hero-rail'),
          resume: rect('.home .horizontal .section-head'),
        }
      }))
    }
    return layouts
  }
  let loading
  await openFeatured(page, async () => {
    await expect(page.getByRole('status', { name: '正在加载热门影视' })).toBeVisible()
    await expect(page.locator('.hero').getByRole('button')).toHaveCount(0)
    loading = await measure()
  })
  await expect(page.locator('.hero-skeleton')).toHaveCount(0)
  expect(await measure()).toEqual(loading)
})

test('web 精选每小时整批更新满额推荐，等待与失败期间保留原片单', async (t) => {
  const { page, button } = await openApp(t)
  const { tvCharts, movieCharts, byTitle } = await openFeatured(page)
  const hero = page.locator('.hero')
  const cards = hero.locator('.thumbs button')
  const hour = 60 * 60_000
  const requests = []
  page.on('request', (req) => {
    if (req.url().includes('/charts/')) requests.push(req.url().split('/').at(-1))
  })

  await button('电影').click()
  await expect(hero).toHaveCount(0)
  await page.clock.fastForward(hour / 2)
  await button('精选').click()
  await expect(cards).toHaveCount(12)
  await button('暂停轮播').click()
  await button('推荐 精选电影1').click()
  await button('展开完整简介').click()
  const dialog = page.getByRole('dialog', { name: '精选电影1' })
  await expect(dialog).toBeVisible()

  const next = { id: '300001', title: '新上榜电影', rate: 9.2 }
  byTitle.set(next.title, {
    ...byTitle.get(movieCharts[0].title),
    title: next.title,
    key: next.id,
    douban: next.id,
  })
  movieCharts[0] = next
  tvCharts[0].rate = 9.4
  const gate = Promise.withResolvers()
  t.after(() => gate.resolve())
  await page.route('**/search', async (route) => {
    if (route.request().postDataJSON().query === next.title) await gate.promise
    await route.fallback()
  })
  await page.clock.fastForward(hour / 2 - 10_000)
  expect(requests).toEqual([])
  await page.clock.fastForward(11_000)
  await expect.poll(() => requests.length).toBe(2)
  expect(requests.sort()).toEqual(['movie', 'tv'])
  await expect(cards).toHaveCount(12)
  await expect(hero.locator('h1')).toHaveText('精选电影1')
  gate.resolve()
  await expect(hero.locator('.thumb-title', { hasText: next.title })).toHaveCount(1)
  await expect(cards).toHaveCount(12)
  await expect(hero.locator('.thumb-title', { hasText: '精选电影1' })).toHaveCount(0)
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await button('推荐 精选剧集1').click()
  await expect(hero).toContainText('豆瓣 9.4')

  await page.route('**/charts/movie', (route) => route.fulfill({ status: 502 }), { times: 1 })
  await page.clock.fastForward(hour + 1000)
  await expect(hero.locator('.featured-retry')).toBeVisible()
  await expect(cards).toHaveCount(12)
  await expect(button('推荐 新上榜电影')).toBeVisible()
  await hero.locator('.featured-retry').click()
  await expect(hero.locator('.featured-retry')).toHaveCount(0)
  await expect(cards).toHaveCount(12)
})

test('desktop 精选离开期间到期，返回时刷新评分', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const { tvCharts } = await openFeatured(page)
  await page.clock.fastForward(55 * 60_000)
  await button('电影').click()
  await expect(page.locator('.hero')).toHaveCount(0)
  tvCharts[0].rate = 9.6
  await page.clock.fastForward(6 * 60_000)
  await button('精选').click()
  await expect(page.locator('.hero')).toContainText('豆瓣 9.6')
})

test('web 精选推荐多条渲染、点击切换、长按拖动不误触、简介展开与悬停暂停自动轮播', async (t) => {
  const { page } = await openApp(t)
  const { fullMovieSummary } = await openFeatured(page)
  const hero = page.locator('section.hero')
  const heading = hero.locator('.hero-copy h1')
  const thumbs = hero.locator('.thumbs')
  const cards = thumbs.locator('button')

  await expect(heading).toHaveText('精选剧集1')
  await expect(hero.locator('.backdrop img')).toHaveAttribute('src', /backdrop\.webp&image=1/)
  await expect(hero.locator('.backdrop')).toHaveCSS('filter', 'none')
  await expect(hero.locator('.backdrop')).toHaveAttribute('data-shape', 'wide')
  const bounds = await hero.boundingBox()
  const first = await cards.first().boundingBox()
  const pause = await hero.getByRole('button', { name: '暂停轮播' }).boundingBox()
  expect(first.x).toBeGreaterThan(bounds.width / 2)
  expect(first.y).toBeGreaterThan(bounds.y + bounds.height * 0.6)
  expect(first.width).toBeLessThan(bounds.width * 0.08)
  expect(pause.y).toBeLessThan(bounds.y + bounds.height / 3)
  await expect(cards.nth(0)).toHaveAttribute('aria-label', '推荐 精选剧集1')
  await expect(cards.nth(1)).toHaveAttribute('aria-label', '推荐 精选电影1')
  expect(await thumbs.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await expect(cards.first()).toBeInViewport({ ratio: 0.99 })
  await expectCenteredPick(cards)
  await expect(cards.last()).toBeInViewport({ ratio: 0.99 })

  await cards.nth(1).click()
  await expect(heading).toHaveText('精选电影1')
  await expect(hero.locator('.backdrop[data-shape=portrait] img')).toHaveAttribute('src', /poster\.webp&image=1/)
  await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'true')
  await expectCenteredPick(cards)

  const box = await thumbs.boundingBox()
  expect(box).not.toBeNull()
  const beforeScroll = await thumbs.evaluate((el) => el.scrollLeft)
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.15, box.y + box.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect.poll(() => thumbs.evaluate((el) => el.scrollLeft)).toBeGreaterThan(beforeScroll + 30)
  await expect(heading).toHaveText('精选电影1')
  await expect(cards.nth(1)).toHaveAttribute('aria-pressed', 'true')

  const summaryTrigger = hero.getByRole('button', { name: '展开完整简介' })
  await expect(summaryTrigger).toBeVisible()
  await expect(summaryTrigger).toContainText('更多')
  await summaryTrigger.click()
  await expect(page.locator('.hero-popover')).toHaveCount(0)
  const filmDialog = page.getByRole('dialog', { name: '精选电影1' })
  await expect(filmDialog).toBeVisible()
  await expect(filmDialog).toContainText('豆瓣 8.3')
  await expect(filmDialog).toContainText(fullMovieSummary)
  await expect(filmDialog).toContainText('陈导')
  await expect(filmDialog).toContainText('周衡 沈宁')
  await page.clock.fastForward(7000)
  await expect(heading).toHaveText('精选电影1')

  await page.keyboard.press('Escape')
  await expect(filmDialog).toHaveCount(0)

  await heading.hover()
  await expect(hero.locator('.thumb-progress em')).toHaveCount(1)

  await hero.locator('.hero-rail').hover()
  await expect(hero.locator('.thumb-progress em')).toHaveCount(0)
  await page.clock.fastForward(7000)
  await expect(heading).toHaveText('精选电影1')

  const heroBox = await hero.boundingBox()
  expect(heroBox).not.toBeNull()
  await page.mouse.move(10, Math.round(heroBox.y + heroBox.height + 40))
  await expect(hero.locator('.thumb-progress em')).toHaveCount(1)
  await page.clock.fastForward(6500)
  await expect(heading).toHaveText('精选剧集2')
  await expectCenteredPick(cards)

  await hero.getByRole('button', { name: '暂停轮播' }).click()
  await page.mouse.move(5, 5)
  await expect(hero.locator('.thumb-progress em')).toHaveCount(0)
  await page.clock.fastForward(7000)
  await expect(heading).toHaveText('精选剧集2')
  await cards.first().click()
  await expect(heading).toHaveText('精选剧集1')
  await expectCenteredPick(cards)
  await cards.last().click()
  await expect(heading).toHaveText('精选电影6')
  await expectCenteredPick(cards)
  await expect(cards.first()).toBeInViewport({ ratio: 0.99 })
  await hero.getByRole('button', { name: '继续轮播' }).click()
  await page.mouse.move(5, 5)
  await expect(hero.locator('.thumb-progress em')).toHaveCount(1)
  await page.clock.fastForward(6500)
  await expect(heading).toHaveText('精选剧集1')
  await expectCenteredPick(cards)
  await page.clock.fastForward(6500)
  await expect(heading).toHaveText('精选电影1')
  await expectCenteredPick(cards)
  await page.setViewportSize({ width: 880, height: 600 })
  await expectCenteredPick(cards)
  await page.setViewportSize({ width: 390, height: 844 })
  await expectCenteredPick(cards)
  await thumbs.evaluate((rail) => { rail.scrollLeft += 64 })
  await cards.nth(1).click()
  await expectCenteredPick(cards)
})

test('web 移动端 390px 搜索页工具栏换行不遮挡分类 Tab，可自由来回切换', async (t) => {
  const { page, mountStream } = await openApp(t)
  await page.setViewportSize({ width: 390, height: 844 })
  await mountStream((payload, emit) => {
    const first = payload.queries[0]
    const films = [
      {
        key: 'm1',
        title: '功夫',
        year: '2004',
        genre: '喜剧片',
        area: '香港',
        image: poster,
        summary: '',
        note: 'HD',
        lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://demo.test/kf.m3u8' }] }],
        canonical: {
          contentClass: 'feature',
          primaryKind: 'movie',
          secondaryKinds: [],
          confidence: 'high',
          genres: ['喜剧'],
          regions: ['中国香港'],
          year: 2004,
          normTitle: '功夫',
        },
      },
      {
        key: 's1',
        title: '25-26赛季中甲石家庄功夫集锦',
        year: '2025',
        genre: '足球',
        area: '内地',
        image: poster,
        summary: '',
        note: 'HD',
        lines: [{ name: '高清', episodes: [{ name: '全场', url: 'https://demo.test/sp.m3u8' }] }],
        canonical: {
          contentClass: 'sports',
          primaryKind: 'other',
          secondaryKinds: [],
          confidence: 'high',
          genres: ['体育'],
          regions: ['中国大陆'],
          year: 2025,
          normTitle: '中甲石家庄功夫',
        },
      },
    ]
    emit('batch', { index: 0, kind: first.kind, url: first.url, films })
  })

  const input = page.getByLabel('搜索影片', { exact: true })
  await input.fill('功夫')
  await input.press('Enter')

  const tabs = page.locator('.search-tabs-bar')
  const toolbar = page.locator('.search-toolbar')
  const allTab = page.getByRole('tab', { name: /全部/ })
  const sportsTab = page.getByRole('tab', { name: /体育/ })
  await expect(sportsTab).toBeVisible()

  const tabsBox = await tabs.boundingBox()
  const toolbarBox = await toolbar.boundingBox()
  expect(tabsBox && toolbarBox && toolbarBox.y >= tabsBox.y + tabsBox.height - 1).toBe(true)

  await sportsTab.click()
  await expect(sportsTab).toHaveAttribute('aria-selected', 'true')
  await allTab.click()
  await expect(allTab).toHaveAttribute('aria-selected', 'true')
})

test('desktop 移动端下载管理钻取复位滚动、区分播放与继续图标且封面角标不截断', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.setViewportSize({ width: 390, height: 844 })
  const filler = Array.from({ length: 8 }, (_, i) => ({
    id: 'f' + i,
    groupKey: 'filler-' + i,
    groupTitle: '占位剧集 ' + (i + 1),
    episodeName: '第01集',
    quality: '1080P',
    poster,
    title: '占位剧集 ' + (i + 1) + ' · 第01集 · 1080P',
    url: 'https://demo.test/f' + i + '.mp4',
    name: 'f' + i + '.mp4',
    status: 'done',
    done: 100,
    total: 100,
    bytesDone: 50 * 1048576,
    bytesTotal: 50 * 1048576,
    error: '',
    createdAt: 2000 - i,
  }))
  const targetJobs = Array.from({ length: 12 }, (_, i) => ({
    id: 'z' + i,
    groupKey: 'zombie|2022',
    groupTitle: '僵尸校园',
    episodeName: '第' + String(i + 1).padStart(2, '0') + '集',
    quality: '1080P',
    poster,
    title: '僵尸校园 · 第' + String(i + 1).padStart(2, '0') + '集 · 1080P',
    url: 'https://demo.test/z' + i + '.m3u8',
    name: 'z' + i + '.hls',
    status: i < 3 ? 'done' : 'paused',
    done: i < 3 ? 100 : 20,
    total: 100,
    bytesDone: i < 3 ? 100 * 1048576 : 20 * 1048576,
    bytesTotal: i < 3 ? 100 * 1048576 : null,
    error: '',
    createdAt: 1000 - i,
  }))
  await page.route('**/downloads', (route) => route.fulfill({ json: [...filler, ...targetJobs] }))
  await button('下载管理').click()

  const card = page.getByRole('group', { name: '僵尸校园', exact: true })
  await expect(card).toBeVisible()
  const badge = card.locator('button[aria-label="查看 僵尸校园 分集"] span').first()
  await expect(badge).toHaveText('3/12 集')
  expect(await badge.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)

  const playSvg = await card.getByRole('button', { name: '离线播放', exact: true }).locator('svg').innerHTML()
  const resumeSvg = await card.getByRole('button', { name: '全部继续', exact: true }).locator('svg').innerHTML()
  expect(playSvg).not.toBe(resumeSvg)

  const scroll = page.locator('.scroll.overlay-page')
  await scroll.evaluate((el) => {
    el.scrollTop = 420
  })
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(200)

  await card.getByRole('button', { name: '查看 僵尸校园 分集', exact: true }).click()
  await expect(button('返回下载管理')).toBeVisible()
  await expect.poll(() => scroll.evaluate((el) => el.scrollTop)).toBe(0)
  await button('返回下载管理').click()
  await expect(card).toBeInViewport()
  expect(await scroll.evaluate((el) => el.scrollTop)).toBeGreaterThan(200)
})

test('web 搜索 Tab 左边框完整、频道筛选左侧 0px 对齐、键盘操作自定义 Select 与设置中心导航', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  await page.setViewportSize({ width: 1280, height: 800 })
  await mountStream((payload, emit) => {
    const first = payload.queries[0]
    emit('batch', {
      index: 0,
      kind: first.kind,
      url: first.url,
      films: [
        {
          key: 'tv1',
          title: '对齐测试剧',
          year: '2025',
          genre: '国产剧',
          area: '中国大陆',
          image: poster,
          summary: '',
          note: '更新至12集',
          lines: [{ name: '高清', episodes: [{ name: '第01集', url: 'https://align.test/1.m3u8' }] }],
        },
      ],
    })
  })

  await button('电视剧').click()
  await expect(page.locator('.card-name')).toContainText(['对齐测试剧'])
  await expect(page.locator('select')).toHaveCount(0)

  const measureTextLeft = (selector) =>
    page.locator(selector).evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return rect.left + parseFloat(getComputedStyle(el).paddingLeft)
    })

  const sortLeft = await measureTextLeft('.filter-tools .facets button:first-child')
  const gridLeft = await page.locator('.card-grid').evaluate((el) => el.getBoundingClientRect().left)
  expect(Math.abs(sortLeft - gridLeft)).toBeLessThanOrEqual(1)

  const rowTextLefts = await page.locator('.catalog-filters .filter-row .facets button:first-child').evaluateAll(
    (els) =>
      els.map((el) => {
        const rect = el.getBoundingClientRect()
        return rect.left + parseFloat(getComputedStyle(el).paddingLeft)
      }),
  )
  expect(rowTextLefts.length).toBeGreaterThanOrEqual(4)
  for (const x of rowTextLefts) {
    expect(Math.abs(x - sortLeft)).toBeLessThanOrEqual(1)
  }

  await page.setViewportSize({ width: 880, height: 600 })
  const yearBtn = page.locator('.catalog-filters').getByRole('group', { name: '年份' }).locator('button').first()
  const yearLeftBefore = await yearBtn.evaluate(
    (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft),
  )
  const moreYear = page.locator('.catalog-filters').getByRole('button', { name: '更多年份' })
  await expect(moreYear).toBeVisible()
  await moreYear.click()
  const yearLeftAfter = await yearBtn.evaluate(
    (el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft),
  )
  expect(Math.abs(yearLeftAfter - yearLeftBefore)).toBeLessThanOrEqual(0.5)

  await page.setViewportSize({ width: 1280, height: 800 })
  const input = page.getByLabel('搜索影片', { exact: true })
  await input.fill('对齐测试')
  await input.press('Enter')
  const results = page.getByRole('region', { name: '搜索', exact: true })
  await expect(results.locator('select')).toHaveCount(0)

  const allTab = results.getByRole('tab', { name: /全部/ })
  await expect(allTab).toBeVisible()
  const tabMetrics = await allTab.evaluate((el) => {
    const bar = el.closest('.search-tabs-bar')
    const tabRect = el.getBoundingClientRect()
    const barRect = bar.getBoundingClientRect()
    const style = getComputedStyle(el)
    return {
      borderLeftWidth: style.borderLeftWidth,
      insetLeft: tabRect.left - barRect.left,
    }
  })
  expect(tabMetrics.borderLeftWidth).toBe('1px')
  expect(tabMetrics.insetLeft).toBeGreaterThanOrEqual(1)

  const regionSelect = results.getByRole('combobox', { name: '筛选地区', exact: true })
  await regionSelect.focus()
  await page.keyboard.press('ArrowDown')
  const listbox = page.getByRole('listbox', { name: '筛选地区' })
  await expect(listbox).toBeVisible()
  await expect(regionSelect).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(listbox).toHaveCount(0)
  await expect(regionSelect).toHaveText('内地')
  await expect(regionSelect).toBeFocused()

  await page.keyboard.press('ArrowDown')
  await expect(listbox).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(listbox).toHaveCount(0)
  await expect(regionSelect).toBeFocused()

  await button('设置').click()
  await expect(page.locator('select')).toHaveCount(0)
  const settingsNav = page.getByRole('navigation', { name: '设置分组' })
  await expect(settingsNav).toBeVisible()
  await settingsNav.getByRole('button', { name: '关于 KuriTV' }).click()
  await expect(settingsNav.getByRole('button', { name: '关于 KuriTV' })).toHaveAttribute('aria-current', 'location')
  await page.getByRole('button', { name: '管理片源' }).click()
  await expect(page.getByRole('heading', { name: '片源管理' })).toBeVisible()
  await button('返回设置').click()
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible()

  const aboutNavBtn = settingsNav.getByRole('button', { name: '关于 KuriTV' })
  await aboutNavBtn.click()
  await expect(aboutNavBtn).toHaveAttribute('aria-current', 'location')
  await page.setViewportSize({ width: 390, height: 844 })
  const settingsScroller = page.locator('.scroll.overlay-page').last()
  await settingsScroller.evaluate((el) => el.scrollTo(0, el.scrollHeight))
  await expect(aboutNavBtn).toHaveAttribute('aria-current', 'location')
  await expect
    .poll(async () =>
      aboutNavBtn.evaluate((el) => {
        const scroller = el.closest('.settings-nav-scroll')
        if (!scroller) return false
        const sRect = scroller.getBoundingClientRect()
        const bRect = el.getBoundingClientRect()
        return bRect.left >= sRect.left - 1 && bRect.right <= sRect.right + 1
      }),
    )
    .toBe(true)
})

test('web 搜索切换分类保持计数稳定，筛选后向下滚动自动翻页', async (t) => {
  const { page, mountStream } = await openApp(t)
  await page.setViewportSize({ width: 1280, height: 800 })
  const pagedSource = catalog('分页稳定源', 'stable-tabs')
  const requestedPages = []

  const results = await searchCatalog(page, mountStream, '功夫', [pagedSource], async (_source, number) => {
    requestedPages.push(number)
    if (number === 1) {
      const movies = Array.from({ length: 18 }, (_, i) => ({
        key: `m-${i}`,
        title: `功夫电影 ${i + 1}`,
        year: '2024',
        genre: '动作片',
        area: '中国香港',
        image: poster,
        summary: '',
        note: 'HD',
        lines: [{ name: '高清', episodes: [{ name: '正片', url: `https://stable-tabs.test/m-${i}.m3u8` }] }],
      }))
      const drama = {
        key: 'd-1',
        title: '功夫剧集 1',
        year: '2024',
        genre: '国产剧',
        area: '内地',
        image: poster,
        summary: '',
        note: '全12集',
        lines: [{ name: '高清', episodes: pagedSource.episodes }],
      }
      const sports = {
        key: 's-1',
        title: '功夫足球集锦',
        year: '2025',
        genre: '足球',
        area: '内地',
        image: poster,
        summary: '',
        note: 'HD',
        lines: [{ name: '高清', episodes: [{ name: '全场', url: 'https://stable-tabs.test/s-1.m3u8' }] }],
        canonical: {
          contentClass: 'sports',
          primaryKind: 'other',
          secondaryKinds: [],
          confidence: 'high',
          genres: ['体育'],
          regions: ['内地'],
          year: 2025,
          normTitle: '功夫足球集锦',
        },
      }
      return { json: [...movies, drama, sports] }
    }
    if (number === 2) {
      return {
        json: [
          {
            key: 'd-2',
            title: '功夫剧集 2',
            year: '2025',
            genre: '国产剧',
            area: '内地',
            image: poster,
            summary: '',
            note: '全24集',
            lines: [{ name: '高清', episodes: pagedSource.episodes }],
          },
          {
            key: 'm-19',
            title: '功夫电影 19',
            year: '2025',
            genre: '动作片',
            area: '中国香港',
            image: poster,
            summary: '',
            note: 'HD',
            lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://stable-tabs.test/m-19.m3u8' }] }],
          },
        ],
      }
    }
    return { json: [] }
  })

  await expect(results.getByRole('tab', { name: /全部\s*20/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /电影\s*18/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /电视剧\s*1/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /体育\s*1/ })).toBeVisible()
  expect(requestedPages).toEqual([1])

  await results.getByRole('tab', { name: /体育\s*1/ }).click()
  await expect(results.locator('.card')).toHaveCount(1)
  await page.waitForTimeout(300)
  expect(requestedPages).toEqual([1])
  await expect(results.getByRole('tab', { name: /全部\s*20/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /电影\s*18/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /电视剧\s*1/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /体育\s*1/ })).toBeVisible()

  await results.getByRole('tab', { name: /电视剧\s*1/ }).click()
  await expect(results.locator('.card')).toHaveCount(1)
  await page.waitForTimeout(300)
  expect(requestedPages).toEqual([1])
  await expect(results.getByRole('tab', { name: /全部\s*20/ })).toBeVisible()

  const loadMore = results.getByRole('button', { name: '加载更多搜索结果', exact: true })
  await expect(loadMore).toHaveCount(0)
  await results.locator('.card').first().hover()
  await page.mouse.wheel(0, 440)
  await expect(results.getByRole('tab', { name: /全部\s*22/ })).toBeVisible()
  await expect(results.getByRole('tab', { name: /电视剧\s*2/ })).toBeVisible()
  await expect(results.locator('.card')).toHaveCount(2)
  expect(requestedPages).toEqual([1, 2])
})

test('desktop 播放器打开投屏面板后自动搜索 DLNA 设备并支持重新搜索', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.evaluate(() => {
    const original = window.__TAURI_INTERNALS__.invoke
    window.__castScanCount = 0
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'cast_devices') {
        window.__castScanCount++
        return [
          { id: 'tv-1', name: '客厅 Apple TV' },
          { id: 'tv-2', name: '卧室 Sony 电视' },
        ]
      }
      return original(cmd, args)
    }
  })

  await openAnime(button)
  await button('播放 星轨').click()
  await expect(page.locator('video')).toBeAttached()

  await button('投屏').click()
  const castDialog = page.getByRole('dialog', { name: '投屏' })
  await expect(castDialog).toBeVisible()
  await expect(castDialog.getByRole('button', { name: '客厅 Apple TV' })).toBeVisible()
  await expect(castDialog.getByRole('button', { name: '卧室 Sony 电视' })).toBeVisible()
  expect(await page.evaluate(() => window.__castScanCount)).toBe(1)

  await page.waitForTimeout(200)
  expect(await page.evaluate(() => window.__castScanCount)).toBe(1)

  await castDialog.getByRole('button', { name: /重新搜索/ }).click()
  await expect.poll(() => page.evaluate(() => window.__castScanCount)).toBe(2)
})

test('desktop 屏蔽非输入区域默认右键菜单，保留文本输入框原生菜单', async (t) => {
  const { page } = await openApp(t, 'desktop')
  const blockedOnCanvas = await page.evaluate(() => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    document.body.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(blockedOnCanvas).toBe(true)

  const input = page.getByLabel('搜索影片', { exact: true })
  const blockedOnInput = await input.evaluate((el) => {
    const event = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    el.dispatchEvent(event)
    return event.defaultPrevented
  })
  expect(blockedOnInput).toBe(false)
})

test('desktop 虚拟列表换列时保留详情与下载选择，关闭后恢复滚动加载', async (t) => {
  const { page, mountStream } = await openApp(t, 'desktop')
  await page.setViewportSize({ width: 1280, height: 800 })
  const source = catalog('换列测试源', 'resize')
  const pages = []
  const films = Array.from({ length: 210 }, (_, i) => ({
    ...show(source, '换列剧集' + String(i + 1).padStart(3, '0')),
    lines: [
      {
        name: '高清',
        episodes: source.episodes.map(({ name }, n) => ({ name, url: source.url + '/' + i + '-' + n + '.mp4' })),
      },
    ],
  }))
  const results = await searchCatalog(page, mountStream, '换列剧集', [source], (_, number) => {
    pages.push(number)
    return { json: number === 1 ? films : [] }
  })
  const scroller = page.locator('.scroll.overlay-page')
  const nearEnd = () => scroller.evaluate((el) => el.scrollTo(0, el.scrollHeight - el.clientHeight - 16))
  await expect(results.locator('.card')).toHaveCount(60)
  await nearEnd()
  await expect(results.locator('.card')).toHaveCount(120)
  await nearEnd()
  await expect(results.locator('.card-grid[data-index]').first()).toBeAttached()
  await scroller.evaluate((el) => el.scrollTo(0, 1700))
  const row = scroller.locator('.card-grid[data-index="5"]')
  await expect(row.locator('.card')).toHaveCount(6)
  const title = await row.locator('.card-name').first().innerText()
  await row.getByRole('button', { name: '选集 ' + title, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: title, exact: true })
  await dialog.getByRole('button', { name: '下载', exact: true }).click()
  const second = dialog.getByRole('button', { name: '第02集', exact: true })
  await second.click()
  await expect(second).toHaveAttribute('aria-pressed', 'true')
  await page.setViewportSize({ width: 1100, height: 800 })
  await expect(row.locator('.card')).toHaveCount(5)
  await expect(second).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog.getByRole('button', { name: '开始下载 · 2 集' })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(dialog.getByRole('button', { name: '下载', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  expect(pages).toEqual([1])
  await expect
    .poll(async () => {
      await nearEnd()
      return pages
    })
    .toEqual([1, 2])
})

test('web 横屏小窗口的默认倍速列表完整可见，缩放后仍能选中末项', async (t) => {
  const { page, button } = await openApp(t)
  await page.setViewportSize({ width: 844, height: 390 })
  await button('设置').click()
  const speed = page.getByRole('combobox', { name: '默认倍速' })
  await speed.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  await page.mouse.move(0, 0)
  await speed.press('End')
  const menu = page.getByRole('listbox', { name: '默认倍速' })
  const last = menu.getByRole('option', { name: '3×', exact: true })
  await expect(menu).toBeInViewport({ ratio: 0.99 })
  await expect(last).toBeInViewport({ ratio: 0.99 })
  await page.setViewportSize({ width: 844, height: 330 })
  await expect(menu).toBeInViewport({ ratio: 0.99 })
  await expect(last).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Enter')
  await expect(speed).toHaveText('3×')
  await expect(speed).toBeFocused()
  await speed.click()
  await expect(last).toBeInViewport({ ratio: 0.99 })
  await menu.getByRole('option', { name: '2×', exact: true }).click()
  await expect(speed).toHaveText('2×')
})

test('web 精选缩略图用 Tab 移动焦点后，方向键从焦点处切换并循环', async (t) => {
  const { page } = await openApp(t)
  const source = catalog('键盘测试源', 'hero-keys')
  const charts = Array.from({ length: 4 }, (_, i) => ({
    id: String(701001 + i),
    title: '键盘推荐' + (i + 1),
    rate: 8.5,
  }))
  await seedLibrary(page, { sources: [{ name: source.name, kind: 'cms', url: source.url, enabled: true }] })
  await page.route('**/charts/tv', (route) => route.fulfill({ json: charts.slice(0, 2) }))
  await page.route('**/charts/movie', (route) => route.fulfill({ json: charts.slice(2) }))
  await page.route('**/search', (route) => {
    const { query } = route.request().postDataJSON()
    const index = charts.findIndex((row) => row.title === query)
    if (index < 0) return route.fulfill({ json: [] })
    const film = {
      ...show(source, query),
      douban: charts[index].id,
      genre: index < 2 ? '国产剧' : '剧情片',
      area: '中国大陆',
      image: poster,
    }
    return route.fulfill({ json: [film] })
  })
  await page.reload()
  const cards = page.getByRole('group', { name: '切换推荐' }).getByRole('button')
  await expect(cards).toHaveCount(4)
  await cards.first().focus()
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(cards.nth(2)).toBeFocused()
  await expect(cards.first()).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('ArrowRight')
  await expect(cards.last()).toBeFocused()
  await expect(cards.last()).toHaveAttribute('aria-pressed', 'true')
  await expectCenteredPick(cards)
  await page.keyboard.press('ArrowRight')
  await expect(cards.first()).toBeFocused()
  await expect(cards.first()).toHaveAttribute('aria-pressed', 'true')
  await expectCenteredPick(cards)
  await page.keyboard.press('ArrowLeft')
  await expect(cards.last()).toBeFocused()
  await expect(cards.last()).toHaveAttribute('aria-pressed', 'true')
  await expectCenteredPick(cards)
})

async function fulfillRangeVideo(route, buffer, contentType = 'video/webm') {
  const range = route.request().headers().range
  if (range) {
    const match = /^bytes=(\d+)-(\d*)$/.exec(range)
    const start = match ? Number(match[1]) : 0
    const end = match && match[2] ? Math.min(buffer.length - 1, Number(match[2])) : buffer.length - 1
    const chunk = buffer.subarray(start, end + 1)
    return route.fulfill({
      status: 206,
      headers: {
        'Accept-Ranges': 'bytes',
        'Content-Range': `bytes ${start}-${end}/${buffer.length}`,
        'Content-Length': String(chunk.length),
      },
      contentType,
      body: chunk,
    })
  }
  return route.fulfill({
    status: 200,
    headers: {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(buffer.length),
    },
    contentType,
    body: buffer,
  })
}

test('desktop 独立画中画复用原视频，支持缩放、浏览、还原和关闭', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.addInitScript(() => {
    window.isTauri = true
    const api = window.__TAURI_INTERNALS__
    const invoke = api.invoke
    api.metadata = { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }
    const open = window.open
    window.open = (...args) => (window.picture = open(...args))
    window.sizes = []
    api.invoke = async (command, args) => {
      if (command === 'plugin:window|is_fullscreen' || command === 'plugin:window|is_always_on_top') return false
      if (command === 'plugin:window|is_focused') return false
      if (command === 'picture_size') return window.sizes.push(args)
      if (command === 'picture_close') return window.picture.close()
      return invoke(command, args)
    }
  })
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  await page.route('**/media?*', (route) => fulfillRangeVideo(route, clip, 'video/mp4'))
  await page.reload()
  await openAnime(button)
  await button('播放 星轨').click()
  const video = page.locator('video')
  await expect.poll(() => video.evaluate((v) => !v.paused && v.currentTime > 0)).toBe(true)
  await video.evaluate((v) => { window.originalVideo = v })
  async function open() {
    const ready = page.waitForEvent('popup')
    await button('画中画').click()
    const popup = await ready
    await expect(popup.locator('canvas')).toBeVisible()
    await expect(popup.locator('video')).toHaveCount(0)
    await expect(button('返回')).toBeVisible()
    return popup
  }
  const popup = await open()
  expect(await page.evaluate(() => window.sizes[0].ratio)).toBe(1)
  const width = await popup.evaluate(() => innerWidth)
  await popup.mouse.move(10, 10)
  await popup.mouse.down()
  await popup.mouse.move(4, 4)
  await popup.mouse.move(30, 30)
  await popup.mouse.up()
  const sizes = await page.evaluate(() => window.sizes.flatMap(({ resize }) => resize ? [resize] : []))
  expect(sizes[0]).toEqual(['nw', width + 6])
  expect(sizes.at(-1)).toEqual(['nw', width - 20])
  await button('返回').click()
  const search = page.getByRole('combobox', { name: '搜索影片' })
  await search.fill('山海')
  await search.press('Enter')
  await expect(button('返回频道')).toBeVisible()
  await popup.mouse.move(120, 90)
  await popup.getByRole('button', { name: '暂停' }).click()
  await expect(video).toHaveJSProperty('paused', true)
  const position = await video.evaluate((v) => v.currentTime)
  await popup.getByRole('button', { name: '快进 10 秒' }).click()
  await expect.poll(() => video.evaluate((v) => v.currentTime)).toBeCloseTo(position + 10, 1)
  await popup.getByRole('slider', { name: '播放进度' }).click()
  await expect.poll(() => video.evaluate((v) => v.currentTime / v.duration)).toBeCloseTo(0.5, 1)
  await popup.getByRole('button', { name: '播放', exact: true }).click()
  await popup.getByRole('button', { name: '返回播放器' }).click()
  await expect(button('画中画')).toBeVisible()
  expect(await video.evaluate((v) => v === window.originalVideo && !v.paused)).toBe(true)
  const again = await open()
  await button('返回').click()
  await again.getByRole('button', { name: '关闭画中画' }).click()
  await expect(video).toHaveCount(0)
  await expect(button('返回频道')).toBeVisible()
  expect(await page.evaluate(() => window.originalVideo.paused)).toBe(true)
})

for (const app of ['web', 'desktop']) {
  test(app + ' 画中画保留播放页，主动返回后可边播边搜，恢复和换片不串播', async (t) => {
    const { page, button } = await openApp(t, app)
    const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
    await page.route('**/media?*', (route) => fulfillRangeVideo(route, clip, 'video/mp4'))
    await openAnime(button)
    await button('播放 星轨').click()
    const video = page.locator('video')
    await expect.poll(() => video.evaluate((v) => !v.paused && v.currentTime > 0)).toBe(true)
    const start = await video.evaluate((v, webkit) => {
      window.originalVideo = v
      Object.defineProperty(document, 'pictureInPictureEnabled', { value: !webkit })
      if (webkit) {
        v.webkitSetPresentationMode = (mode) => {
          v.webkitPresentationMode = mode
          v.dispatchEvent(new Event('webkitpresentationmodechanged'))
        }
        window.leavePicture = () => v.webkitSetPresentationMode('inline')
      } else {
        let current = null
        Object.defineProperty(document, 'pictureInPictureElement', { get: () => current })
        v.requestPictureInPicture = async () => {
          current = v
          v.dispatchEvent(new Event('enterpictureinpicture'))
        }
        window.leavePicture = document.exitPictureInPicture = async () => {
          current = null
          v.dispatchEvent(new Event('leavepictureinpicture'))
        }
      }
      return v.currentTime
    }, app === 'desktop')
    await button('画中画').click()
    const search = page.getByRole('combobox', { name: '搜索影片' })
    await expect(button('退出画中画')).toBeVisible()
    await expect(search).toHaveCount(0)
    await expect(button('返回')).toBeVisible()
    await button('退出画中画').click()
    await expect(button('画中画')).toBeVisible()
    await expect(search).toHaveCount(0)
    await button('画中画').click()
    await expect(button('退出画中画')).toBeVisible()
    if (app === 'web') await page.goBack()
    else await button('返回').click()
    await expect(search).toBeVisible()
    await expect(button('播放 星轨')).toBeVisible()
    await expect(button('退出画中画')).toHaveCount(0)
    expect(await video.evaluate((v) => document.pictureInPictureElement === v ||
      v.webkitPresentationMode === 'picture-in-picture')).toBe(true)
    await page.keyboard.press('Control+k')
    await expect(search).toBeFocused()
    await search.fill('山海')
    await search.press('Enter')
    await expect(button('返回频道')).toBeVisible()
    await page.keyboard.press('Space')
    await page.keyboard.press('Escape')
    await expect(button('返回频道')).toHaveCount(0)
    await expect
      .poll(() => video.evaluate((v) => (v === window.originalVideo && !v.paused ? v.currentTime : 0)))
      .toBeGreaterThan(start)
    await button('我的收藏').click()
    await page.evaluate(() => window.leavePicture())
    await expect(search).toHaveCount(0)
    await expect(video).toHaveJSProperty('paused', false)
    expect(await video.evaluate((v) => v === window.originalVideo)).toBe(true)
    await page.mouse.move(400, 300)
    await button('画中画').click()
    await expect(button('退出画中画')).toBeVisible()
    await page.keyboard.press('Escape')
    await button('返回动漫').click()
    await button('播放 月影').click()
    await expect(page.locator('.player-top')).toContainText('月影')
    await expect(video).toHaveCount(1)
    await expect.poll(() => video.evaluate((v) => !v.paused && v !== window.originalVideo)).toBe(true)
    expect(await page.evaluate(() => {
      const old = window.originalVideo
      return !old.isConnected && old.paused && !document.pictureInPictureElement &&
        old.webkitPresentationMode !== 'picture-in-picture'
    })).toBe(true)
    await page.keyboard.press('Escape')
    await expect(video).toHaveCount(0)
    await expect(search).toBeVisible()
  })
}

test('desktop 续播首帧前保留海报，播放中缓冲只显示居中转圈', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  const gate = Promise.withResolvers()
  await page.setViewportSize({ width: 1024, height: 668 })
  await seedLibrary(page, { history: [{ film: singleQualityFilm, line: 0, ep: 0, time: 122, duration: 420 }] })
  await page.route('**/media?*', async (route) => {
    if (new URL(route.request().url()).searchParams.has('image')) return route.continue()
    await gate.promise
    await fulfillRangeVideo(route, clip, 'video/mp4')
  })
  await page.reload()
  await button('观看历史').click()
  await button('播放 月影').click()
  const video = page.locator('video').first()
  const intro = page.locator('.play-intro')
  const spinner = page.locator('.center-play.spin')
  try {
    await expect(intro).toContainText('正在从 02:02 继续播放')
    await video.evaluate(async (v) => {
      for (const name of ['loadeddata', 'seeked', 'canplay', 'waiting']) {
        v.dispatchEvent(new Event(name))
        await new Promise(requestAnimationFrame)
      }
    })
    await expect(intro.locator('.play-poster img')).toBeVisible()
    await expect(intro).toContainText('正在从 02:02 继续播放')
    await expect(spinner).toHaveCount(0)
  } finally {
    gate.resolve()
  }
  await expect.poll(() => video.evaluate((v) => !v.seeking && v.currentTime > 122.1 && !v.paused)).toBe(true)
  await expect(intro).toHaveCount(0)
  await video.dispatchEvent('waiting')
  await expect(spinner).toBeVisible()
  for (const size of [{ width: 1024, height: 668 }, { width: 823, height: 513 }]) {
    await page.setViewportSize(size)
    const box = await spinner.boundingBox()
    expect(Math.abs(box.x + box.width / 2 - size.width / 2)).toBeLessThan(1)
    expect(Math.abs(box.y + box.height / 2 - size.height / 2)).toBeLessThan(1)
    await expect(intro).toHaveCount(0)
  }
  await video.dispatchEvent('playing')
  await expect(spinner).toHaveCount(0)
})

test('web 进度条单击锁定落点，拖动只在松开时跳转，取消不改变播放位置', async (t) => {
  const { page, button } = await openApp(t)
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  await page.route('**/api/media?*', (route) => fulfillRangeVideo(route, clip, 'video/mp4'))
  await openAnime(button)
  await button('播放 星轨').click()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  const video = page.locator('video').first()
  await video.evaluate((v) => {
    v.pause()
    v.dataset.seeks = '0'
    v.addEventListener('seeking', () => (v.dataset.seeks = String(Number(v.dataset.seeks) + 1)))
  })
  const slider = page.getByRole('slider', { name: '播放进度' })
  const preview = page.locator('.seek-preview')
  const box = await slider.boundingBox()
  const x = (fraction) => box.x + 6 + (box.width - 12) * fraction
  const y = box.y + box.height / 2
  const position = () => video.evaluate((v) => v.currentTime)
  const expectPosition = async (target) => {
    await expect.poll(async () => Math.abs((await position()) - target)).toBeLessThan(0.5)
    await expect.poll(async () => Math.abs(Number(await slider.inputValue()) - target)).toBeLessThan(0.5)
  }

  await page.mouse.move(x(0.3), y)
  await expect(preview).toBeVisible()
  await page.mouse.down()
  await page.mouse.move(x(0.3) + 2, y)
  await page.mouse.up()
  await page.mouse.move(x(0.7), y)
  await expect(preview).toHaveCount(0)
  await expectPosition(126)
  await expect(video).toHaveAttribute('data-seeks', '1')
  await expect(video).toHaveJSProperty('paused', true)

  await page.mouse.move(x(0.4), y - 50)
  await page.mouse.move(x(0.4), y)
  await expect(preview).toBeVisible()
  await page.mouse.down()
  await page.mouse.move(x(0.8), y)
  await expect(page.locator('.scrubbing .seek-preview')).toBeVisible()
  expect(Math.abs((await position()) - 126)).toBeLessThan(0.5)
  await page.mouse.move(x(0.8), y - 50)
  const cache = await page.locator('.timeline-cache').first().boundingBox()
  expect(cache.y + cache.height / 2).toBeCloseTo(y, 0)
  await page.mouse.up()
  await expectPosition(336)
  await expect(video).toHaveAttribute('data-seeks', '2')
  await expect(preview).toHaveCount(0)
  await expect(video).toHaveJSProperty('paused', true)

  await page.mouse.move(x(0.5), y)
  await page.mouse.down()
  await page.mouse.move(x(0.2), y)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expectPosition(336)
  await expect(video).toHaveAttribute('data-seeks', '2')

  await page.mouse.move(x(0.5), y)
  await page.mouse.down()
  await page.mouse.move(x(0.7), y)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await page.mouse.move(x(0.2), y)
  await page.mouse.up()
  await expectPosition(336)
  await expect(video).toHaveAttribute('data-seeks', '2')
  await expect(preview).toHaveCount(0)

  await slider.focus()
  await page.keyboard.press('ArrowLeft')
  await expectPosition(326)
  await video.evaluate((v) => v.play())
  await page.mouse.click(x(0.6), y)
  await page.mouse.move(x(0.1), y)
  await expect(video).toHaveJSProperty('paused', false)
  await expect.poll(position).toBeGreaterThanOrEqual(251.5)
  expect(await position()).toBeLessThan(255)
})

async function openSeekPlaylist(t) {
  const source = catalog('主片源', 'main')
  const target = source.episodes[1].url
  const { page, button } = await openSeries(t, [source], new Map([[target, 'raw']]))
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  const offsets = []
  for (let i = clip.indexOf('sidx'); i >= 0; i = clip.indexOf('sidx', i + 4)) offsets.push(i - 4)
  const body = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:6',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-MAP:URI="/seek.mp4",BYTERANGE="${offsets[0]}@0"`,
    ...offsets.map((start, i) => {
      const length = (offsets[i + 1] ?? clip.length) - start
      return `#EXTINF:6,\n#EXT-X-BYTERANGE:${length}@${start}\n/seek.mp4`
    }),
    '#EXT-X-ENDLIST',
    '',
  ].join('\n')
  await page.route('**/api/media/index.m3u8?*', (route) =>
    route.fulfill({ contentType: 'application/vnd.apple.mpegurl', body }),
  )
  return { page, button, clip, offsets }
}

test('web HLS 连跳后并发补齐两个旧落点，回跳复用已缓存和在途分片', async (t) => {
  const { page, button, clip, offsets } = await openSeekPlaylist(t)
  const release = Promise.withResolvers()
  const requests = []
  const pending = new Set()
  let returning = false
  await page.route('**/seek.mp4', async (route) => {
    const range = route.request().headers().range
    const index = offsets.indexOf(Number(range.split(/[=-]/)[1]))
    if (index === 20 || index === 60) {
      if (returning) requests.push(index)
      if (route.request().resourceType() === 'xhr') return new Promise((done) => page.once('close', done))
      pending.add(index)
      await release.promise
    }
    await fulfillRangeVideo(route, clip, 'video/mp4')
  })
  await button('第02集').click()
  const video = page.locator('video').first()
  await expect.poll(() => video.evaluate((v) => v.readyState >= 3)).toBe(true)
  const slider = page.getByRole('slider', { name: '播放进度' })
  const box = await slider.boundingBox()
  const jump = (time) => page.mouse.click(box.x + 6 + ((box.width - 12) * time) / 420, box.y + box.height / 2)
  try {
    await jump(122)
    await jump(362)
    await jump(242)
    await expect
      .poll(() => video.evaluate((v) => !v.seeking && v.currentTime >= 241 && v.currentTime < 250))
      .toBe(true)
    await expect.poll(() => pending.size).toBe(2)
    await expect(video).toHaveJSProperty('paused', false)
    returning = true
    await jump(122)
    await expect.poll(() => video.evaluate((v) => v.seeking && v.currentTime < 125)).toBe(true)
  } finally {
    release.resolve()
  }
  await expect.poll(() => video.evaluate((v) => !v.seeking && v.readyState >= 2)).toBe(true)
  await expect
    .poll(() =>
      page
        .locator('.timeline-cache')
        .evaluateAll((bars) =>
          bars.some((bar) => parseFloat(bar.style.left) > 85 && parseFloat(bar.style.width) >= 4),
        ),
    )
    .toBe(true)
  await jump(362)
  await expect
    .poll(() => video.evaluate((v) => !v.seeking && v.currentTime >= 361 && v.readyState >= 2))
    .toBe(true)
  expect(requests).toEqual([])
})

test('web HLS 同文件按字节缓存分片，跨空档回跳不重下，退出清理', async (t) => {
  const { page, button, clip } = await openSeekPlaylist(t)
  const requests = []
  let offline = false
  await page.route('**/seek.mp4', (route) => {
    requests.push(route.request().headers().range)
    if (offline) return route.abort()
    return fulfillRangeVideo(route, clip, 'video/mp4')
  })
  await button('第02集').click()
  const video = page.locator('video').first()
  const ranges = () =>
    video.evaluate((v) =>
      Array.from({ length: v.buffered.length }, (_, i) => [v.buffered.start(i), v.buffered.end(i)]),
    )
  const seek = async (time) => {
    await video.evaluate((v, t) => {
      v.currentTime = t
    }, time)
    await expect.poll(() => video.evaluate((v) => !v.seeking && v.readyState >= 2)).toBe(true)
  }
  await expect.poll(async () => (await ranges())[0]?.[1] ?? 0).toBeGreaterThan(78)
  await video.evaluate((v) => v.pause())
  await seek(130)
  await expect.poll(async () => (await ranges()).at(-1)?.[1] ?? 0).toBeGreaterThan(218)
  await seek(400)
  await expect.poll(async () => (await ranges())[0]?.[0] ?? 0).toBeGreaterThan(130)
  await seek(10)
  await expect.poll(async () => (await ranges())[0]?.[1] ?? 0).toBeGreaterThanOrEqual(100)
  await expect(page.locator('.timeline-cache')).toHaveCount(3)
  expect((await ranges()).some(([start, end]) => start <= 130 && end > 130)).toBe(false)
  const loaded = requests.length
  offline = true
  await seek(130)
  await seek(10)
  expect(requests).toHaveLength(loaded)
  await button('返回').click()
  await page.waitForLoadState('networkidle')
  await expect
    .poll(() =>
      page.evaluate(
        async () =>
          (await indexedDB.databases()).filter((db) => db.name.startsWith('kuritv-segments-')).length,
      ),
    )
    .toBe(0)
})

test('web 跨 URL 切换画质后台预热零中断，就绪后原子热切、触发流光海浪转场并释放旧槽', async (t) => {
  const clipSd = await readFile(fileURLToPath(new URL('./fixtures/seamless-a.webm', import.meta.url)))
  const clipHd = await readFile(fileURLToPath(new URL('./fixtures/seamless-b.webm', import.meta.url)))
  const gate480 = Promise.withResolvers()
  const { page, button } = await openApp(t)

  await page.route('**/api/media?*', async (route) => {
    const target = new URL(route.request().url()).searchParams.get('url') ?? ''
    if (target.includes('-480.mp4')) {
      await gate480.promise
      return fulfillRangeVideo(route, clipHd)
    }
    return fulfillRangeVideo(route, clipSd)
  })

  try {
    await openAnime(button)
    await button('播放 星轨').click()

    const player = page.locator('.player')
    await expect(player).toHaveAttribute('data-active-slot', '0')
    await page.waitForFunction(() => {
      const v = document.querySelector('video[data-slot="0"]')
      return !!v && v.readyState >= 3 && !v.paused && v.currentTime > 0.3
    })

    const qualityBtn = button('清晰度')
    await expect(qualityBtn).toHaveText('1080P')
    await qualityBtn.click()
    const panel = page.locator('.player-panel[aria-label="清晰度"]')
    await panel.getByRole('button', { name: '480P 标清', exact: true }).click()

    const prepPill = page.locator('[data-swap-status="preparing"]')
    await expect(prepPill).toContainText('正在准备 480P 标清…')
    await expect(prepPill.getByRole('button', { name: '取消切换' })).toBeVisible()
    await expect(qualityBtn).toHaveAttribute('data-preparing', 'true')
    await expect(qualityBtn).toHaveText('1080P')
    await expect(page.locator('.center-play.spin')).toHaveCount(0)
    await expect(page.locator('[data-video-slot="1"]')).toHaveAttribute('data-slot-role', 'warming')

    const beforeTime = await page.evaluate(() => {
      const s0 = document.querySelector('video[data-slot="0"]')
      const s1 = document.querySelector('video[data-slot="1"]')
      return {
        t0: s0?.currentTime ?? 0,
        paused0: s0?.paused ?? true,
        muted0: s0?.muted ?? true,
        muted1: s1?.muted ?? false,
      }
    })
    expect(beforeTime.paused0).toBe(false)
    expect(beforeTime.muted0).toBe(false)
    expect(beforeTime.muted1).toBe(true)

    await page.waitForTimeout(380)
    const duringTime = await page.evaluate(() => {
      const s0 = document.querySelector('video[data-slot="0"]')
      return { t: s0?.currentTime ?? 0, paused: s0?.paused ?? true }
    })
    expect(duringTime.paused).toBe(false)
    expect(duringTime.t).toBeGreaterThan(beforeTime.t0 + 0.15)

    const sawWave = page.evaluate(
      () =>
        new Promise((resolve) => {
          const el = document.querySelector('.player')
          if (!el) return resolve(false)
          if (el.getAttribute('data-wave-transition') === 'reveal') return resolve(true)
          const observer = new MutationObserver(() => {
            if (el.getAttribute('data-wave-transition') === 'reveal') {
              observer.disconnect()
              resolve(true)
            }
          })
          observer.observe(el, { attributes: true, attributeFilter: ['data-wave-transition'] })
          setTimeout(() => {
            observer.disconnect()
            resolve(false)
          }, 8000)
        }),
    )
    gate480.resolve()

    await expect(player).toHaveAttribute('data-active-slot', '1', { timeout: 8000 })
    expect(await sawWave).toBe(true)
    await expect(page.locator('[data-swap-status="succeeded"]')).toContainText('已切换至 480P 标清')
    await expect(qualityBtn).toHaveText('480P')
    await expect(page.locator('.center-play.spin')).toHaveCount(0)

    await expect(page.locator('video')).toHaveCount(1, { timeout: 3000 })
    const afterState = await page.evaluate(() => {
      const v = document.querySelector('video[data-slot="1"]')
      return {
        exists: !!v,
        paused: v?.paused ?? true,
        muted: v?.muted ?? true,
        width: v?.videoWidth ?? 0,
        time: v?.currentTime ?? 0,
      }
    })
    expect(afterState.exists).toBe(true)
    expect(afterState.paused).toBe(false)
    expect(afterState.muted).toBe(false)
    expect(afterState.width).toBe(640)
    expect(afterState.time).toBeGreaterThan(beforeTime.t0)
  } finally {
    gate480.resolve()
  }
})

test('web 切换目标画质失败时安全中止后台预热，当前画面与时间轴零中断并保留原画质状态', async (t) => {
  const clipSd = await readFile(fileURLToPath(new URL('./fixtures/seamless-a.webm', import.meta.url)))
  const { page, button } = await openApp(t)

  await page.route('**/api/media?*', async (route) => {
    const target = new URL(route.request().url()).searchParams.get('url') ?? ''
    if (target.includes('-480.mp4')) {
      return route.fulfill({ status: 500, body: 'Upstream Error' })
    }
    return fulfillRangeVideo(route, clipSd)
  })

  await openAnime(button)
  await button('播放 星轨').click()

  const player = page.locator('.player')
  await page.waitForFunction(() => {
    const v = document.querySelector('video[data-slot="0"]')
    return !!v && v.readyState >= 3 && !v.paused && v.currentTime > 0.3
  })
  const beforeTime = await page.evaluate(() => document.querySelector('video[data-slot="0"]')?.currentTime ?? 0)

  const qualityBtn = button('清晰度')
  await qualityBtn.click()
  const panel = page.locator('.player-panel[aria-label="清晰度"]')
  await panel.getByRole('button', { name: '480P 标清', exact: true }).click()

  await expect(page.locator('[data-swap-status="failed"]')).toContainText(
    '480P 标清 暂不可用，已保持当前画质继续播放',
    { timeout: 6000 },
  )
  await expect(page.locator('.play-state')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.locator('.center-play.spin')).toHaveCount(0)
  await expect(player).toHaveAttribute('data-active-slot', '0')
  await expect(qualityBtn).toHaveText('1080P')
  await expect(page.locator('video')).toHaveCount(1)

  await page.waitForTimeout(350)
  const afterState = await page.evaluate(() => {
    const v = document.querySelector('video[data-slot="0"]')
    return { t: v?.currentTime ?? 0, paused: v?.paused ?? true, muted: v?.muted ?? true }
  })
  expect(afterState.paused).toBe(false)
  expect(afterState.muted).toBe(false)
  expect(afterState.t).toBeGreaterThan(beforeTime + 0.15)

  await qualityBtn.click()
  await expect(panel.getByRole('button', { name: '1080P 蓝光', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true',
  )
})

test('web 预热中途改切其他画质或切集立即取消旧预热，零串音零竞态', async (t) => {
  const clipA = await readFile(fileURLToPath(new URL('./fixtures/seamless-a.webm', import.meta.url)))
  const clipB = await readFile(fileURLToPath(new URL('./fixtures/seamless-b.webm', import.meta.url)))
  const gate4k = Promise.withResolvers()
  const gate1080 = Promise.withResolvers()
  const srcSd = catalog('清流源', 'swap-sd')
  const srcHd = catalog('蓝光源', 'swap-hd')
  const src4k = catalog('超清源', 'swap-4k')
  const { page, button, mountStream } = await openApp(t)

  const results = await searchCatalog(page, mountStream, '竞态测试剧', [srcSd, srcHd, src4k], (source) => {
    const suffix = source === srcSd ? '720' : source === srcHd ? '1080' : '2160'
    const label = source === srcSd ? '720p' : source === srcHd ? '1080p' : '4k'
    return {
      json: [
        {
          key: 'swap-race-' + suffix,
          title: '竞态测试剧',
          year: '2026',
          genre: '国产剧',
          lines: [
            {
              name: label,
              episodes: [
                { name: '第01集', url: `https://race.test/ep1-${suffix}.mp4` },
                { name: '第02集', url: `https://race.test/ep2-${suffix}.mp4` },
              ],
            },
          ],
        },
      ],
    }
  })

  let hold4k = true
  await page.route('**/api/media?*', async (route) => {
    const req = route.request()
    const target = new URL(req.url()).searchParams.get('url') ?? ''
    const range = req.headers().range
    if (range === 'bytes=0-131071') {
      if (target.includes('-720.mp4')) return fulfillRangeVideo(route, clipA)
      return route.fulfill({ status: 408 })
    }
    if (target.includes('ep1-2160.mp4') && hold4k) {
      await gate4k.promise
      return fulfillRangeVideo(route, clipB)
    }
    if (target.includes('ep1-1080.mp4')) {
      await gate1080.promise
      return fulfillRangeVideo(route, clipB)
    }
    if (target.includes('ep2-')) return fulfillRangeVideo(route, clipB)
    return fulfillRangeVideo(route, clipA)
  })

  try {
    await expect(results.locator('.card')).toHaveCount(1)
    await button('选集 竞态测试剧').click()
    await button('第01集').click()

    const player = page.locator('.player')
    await page.waitForFunction(() => {
      const v = document.querySelector('video[data-slot="0"]')
      return !!v && v.readyState >= 3 && !v.paused && v.currentTime > 0.25
    })

    const qualityBtn = button('清晰度')
    await qualityBtn.click()
    const panel = page.locator('.player-panel[aria-label="清晰度"]')
    await expect(panel.getByRole('button', { name: '4K 超清', exact: true })).toBeVisible()
    await panel.getByRole('button', { name: '4K 超清', exact: true }).click()
    await expect(page.locator('[data-swap-status="preparing"]')).toContainText('正在准备 4K 超清…')

    await qualityBtn.click()
    await panel.getByRole('button', { name: '1080P 蓝光', exact: true }).click()
    await expect(page.locator('[data-swap-status="preparing"]')).toContainText('正在准备 1080P 蓝光…')

    gate4k.resolve()
    await page.waitForTimeout(150)
    const unmutedCountDuringSwap = await page.evaluate(
      () => Array.from(document.querySelectorAll('video')).filter((v) => !v.muted).length,
    )
    expect(unmutedCountDuringSwap).toBeLessThanOrEqual(1)
    await expect(page.locator('[data-swap-status="preparing"]')).toContainText('正在准备 1080P 蓝光…')

    gate1080.resolve()
    await expect(player).toHaveAttribute('data-active-slot', '1', { timeout: 8000 })
    await expect(page.locator('[data-swap-status="succeeded"]')).toContainText('已切换至 1080P 蓝光')
    await expect(qualityBtn).toHaveText('1080P')
    await expect(page.locator('video')).toHaveCount(1, { timeout: 3000 })

    const gate4kSecond = Promise.withResolvers()
    await page.route('**/api/media?*', async (route) => {
      const target = new URL(route.request().url()).searchParams.get('url') ?? ''
      if (target.includes('ep1-2160.mp4')) {
        await gate4kSecond.promise
        return route.fulfill({ status: 500 })
      }
      return fulfillRangeVideo(route, clipB)
    })

    await qualityBtn.click()
    await panel.getByRole('button', { name: '4K 超清', exact: true }).click()
    await expect(page.locator('[data-swap-status="preparing"]')).toContainText('正在准备 4K 超清…')

    await button('下一集').click()
    gate4kSecond.resolve()
    await expect(page.locator('.player-top')).toContainText('竞态测试剧 · 第02集')
    await expect(page.locator('[data-swap-status="preparing"]')).toHaveCount(0)
    await expect(page.locator('[data-swap-status="failed"]')).toHaveCount(0)
    await page.waitForFunction(() => {
      const v = document.querySelector('video')
      return !!v && v.readyState >= 3 && !v.paused && v.currentTime > 0.2
    })
  } finally {
    hold4k = false
    gate4k.resolve()
    gate1080.resolve()
  }
})

test('web 片源筛选按 Escape 先清空，再离开输入框，最后返回设置', async (t) => {
  const { page, button } = await openApp(t)
  await button('设置').click()
  await button('管理片源').click()
  const field = page.getByRole('searchbox', { name: '筛选片源' })
  await field.fill('no-match.test')
  await field.press('Escape')
  await expect(field).toHaveValue('')
  await expect(field).toBeFocused()
  await field.press('Escape')
  await expect(field).not.toBeFocused()
  await expect(page.getByRole('heading', { name: '片源管理' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: '设置', exact: true })).toBeVisible()
})

test('web 频道方向键只移动焦点，回车后切换，设置按组跳转后可直接操作', async (t) => {
  const { page, button } = await openApp(t)
  await button('精选').press('ArrowRight')
  await expect(button('电视剧')).toBeFocused()
  await expect(button('精选')).toHaveAttribute('aria-current', 'page')
  await page.keyboard.press('Enter')
  await expect(button('电视剧')).toHaveAttribute('aria-current', 'page')
  await button('设置').click()
  const nav = page.getByRole('navigation', { name: '设置分组' })
  await nav.getByRole('button', { name: '历史记录' }).press('Enter')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('switch', { name: '记录观看历史' })).toBeFocused()
  await page.setViewportSize({ width: 375, height: 812 })
  await nav.getByRole('button', { name: '关于 KuriTV' }).press('Enter')
  await expect(button('返回电视剧')).toBeInViewport()
  await button('返回电视剧').click()
  await expect(button('电视剧')).toHaveAttribute('aria-current', 'page')
})

test('web 收藏可以按片名查找，清除筛选后恢复完整列表', async (t) => {
  const { page, button } = await openApp(t)
  await openAnime(button)
  const card = page.locator('.card').filter({ has: button('播放 星轨') })
  await card.hover()
  await card.getByRole('button', { name: '收藏', exact: true }).click()
  await button('我的收藏').click()
  const field = page.getByRole('searchbox', { name: '筛选收藏' })
  await field.fill('不存在的影片')
  await expect(page.getByText('没有匹配的影片')).toBeVisible()
  await field.press('Escape')
  await expect(button('播放 星轨')).toBeVisible()
})

test('desktop 窄窗播放操作按行排列，倍速菜单在窗口内，Escape 只关闭菜单并归还焦点', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.setViewportSize({ width: 390, height: 844 })
  await openAnime(button)
  await button('播放 星轨').click()
  const speed = button('倍速')
  for (const width of [390, 320, 880]) {
    await page.setViewportSize({ width, height: 600 })
    await speed.press('Enter')
    const menu = page.locator('.speed-menu')
    await expect(menu).toBeInViewport({ ratio: 0.99 })
    await expect(button('全屏')).toBeInViewport({ ratio: 0.99 })
    const time = await page.locator('.toolbar .time').boundingBox()
    const tools = await speed.boundingBox()
    expect(tools.y > time.y + time.height).toBe(width < 700)
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    await expect(speed).toBeFocused()
  }
})

test('web 方向键浏览海报，退出播放后键盘焦点回到同一部影片', async (t) => {
  const { page, button } = await openApp(t)
  await openAnime(button)
  const films = page.locator('.card-grid .face')
  await films.nth(0).press('ArrowRight')
  await expect(films.nth(1)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('video')).toBeAttached()
  await page.keyboard.press('Escape')
  await expect(films.nth(1)).toBeFocused()
})

test('web 频道保留各自的筛选，窄屏收起后可以单独移除条件', async (t) => {
  const { page, button } = await openApp(t)
  await page.setViewportSize({ width: 360, height: 740 })
  await openAnime(button)
  await button('最新').click()
  await button('2019').click()
  await expect(button('播放 星轨')).toBeVisible()
  await button('收起筛选').click()
  await expect(button('移除年份 2019')).toBeVisible()
  await button('电视剧').click()
  await expect(button('综合')).toHaveAttribute('aria-pressed', 'true')
  await button('动漫').click()
  await expect(button('最新')).toHaveAttribute('aria-pressed', 'true')
  await expect(button('移除分类 国漫')).toBeVisible()
  await button('移除年份 2019').press('Enter')
  await expect(page.locator('.card-grid .card')).toHaveCount(2)
  await expect(button('展开筛选')).toBeFocused()
  await button('展开筛选').click()
  await expect(button('国漫')).toHaveAttribute('aria-pressed', 'true')
  await expect(button('2019')).toHaveAttribute('aria-pressed', 'false')
  await expect(button('最新')).toHaveAttribute('aria-pressed', 'true')
  expect(await page.locator('.catalog-filters').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})

test('desktop 详情下载取消后回到下载按钮，从详情播放再退出后回到影片入口', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await openAnime(button)
  const trigger = button('详情 星轨')
  await trigger.press('Enter')
  const dialog = page.getByRole('dialog', { name: '星轨' })
  const download = dialog.getByRole('button', { name: '下载', exact: true })
  await download.press('Enter')
  await expect(dialog.getByRole('button', { name: '自动' })).toBeFocused()
  await dialog.getByRole('button', { name: '取消' }).press('Enter')
  await expect(download).toBeFocused()
  await dialog.getByRole('button', { name: '立即播放' }).press('Enter')
  await expect(page.locator('video')).toBeAttached()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
})


test('web 长剧可收起简介、定位续播集、从该集开头播放', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  await page.setViewportSize({ width: 390, height: 760 })
  const source = catalog('长剧测试', 'series', Array.from({ length: 78 }, (_, i) => String(i + 1).padStart(2, '0')))
  const film = { ...show(source, seriesTitle), summary: '巡山员在日落前往山谷深处寻找失踪的小狗。'.repeat(18) }
  const saved = { ...film, source: { kind: 'cms', name: source.name, url: source.url } }
  await seedLibrary(page, { history: [{ film: saved, line: 0, ep: 55, time: 759, duration: 2770 }] })
  const results = await searchCatalog(page, mountStream, seriesTitle, [source], (_, n) => ({ json: n === 1 ? [film] : [] }))
  await results.getByRole('button', { name: '选集 ' + seriesTitle }).click()
  const dialog = page.getByRole('dialog', { name: seriesTitle })
  await expect(dialog).toContainText('上次看到 第56集 · 12:39')
  const current = button('第56集')
  await expect(current).toBeInViewport()
  await button('展开简介').click()
  await expect(dialog.locator('.film-summary')).toHaveAttribute('data-collapsed', 'false')
  await button('收起').click()
  await button('1 – 50').click()
  await button('回到当前集').press('Enter')
  await expect(current).toBeFocused()
  await current.press('ArrowRight')
  await expect(button('第57集')).toBeFocused()
  await button('从头播放').click()
  await expect(page.locator('.player-top')).toContainText('第56集')
})

test('desktop 系统全屏和播放器全屏各自退出，返回不会重新进入全屏或保留临时置顶', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
    window.isTauri = true
    const api = window.__TAURI_INTERNALS__
    const original = api.invoke
    let resized
    let fullscreen = true
    let contentFocused = true
    document.hasFocus = () => contentFocused
    window.finishExit = () => {
      contentFocused = false
      resized({ payload: { width: 1320, height: 860 } })
    }
    window.windowChanges = []
    const callbacks = new Map()
    let nextCb = 1
    api.metadata = { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } }
    api.transformCallback = (fn) => {
      const id = nextCb++
      callbacks.set(id, fn)
      return id
    }
    api.invoke = async (cmd, args) => {
      if (cmd === 'plugin:window|is_fullscreen') return fullscreen
      if (cmd === 'plugin:window|is_focused') return true
      if (cmd === 'plugin:webview|set_webview_focus') {
        contentFocused = true
        return window.windowChanges.push(['focus'])
      }
      if (cmd === 'plugin:window|is_always_on_top') return false
      if (cmd === 'plugin:window|set_always_on_top') return window.windowChanges.push(['pin', args.value])
      if (cmd === 'plugin:window|set_fullscreen') {
        window.windowChanges.push(['full', args.value])
        fullscreen = args.value
        resized({ payload: { width: 1320, height: 860 } })
        return
      }
      if (cmd === 'plugin:event|listen') {
        if (args.event === 'tauri://resize') resized = callbacks.get(args.handler)
        return args.handler
      }
      return original(cmd, args)
    }
  })
  await page.reload()
  await openAnime(button)
  const playFilm = button('播放 星轨')
  await playFilm.click()
  await expect(button('退出全屏')).toBeVisible()
  await button('播放设置').click()
  await page.keyboard.press('Escape')
  await expect(page.locator('.player-panel')).toHaveCount(0)
  await expect(button('退出全屏')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(button('全屏')).toBeVisible()
  await page.evaluate(() => window.finishExit())
  await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true)
  await button('窗口置顶').click()
  await expect(button('取消置顶')).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('Meta+BracketLeft')
  await expect(playFilm).toBeVisible()
  await expect.poll(() => page.evaluate(() => window.windowChanges)).toEqual([
    ['full', false], ['focus'], ['pin', true], ['pin', false],
  ])
  await playFilm.click()
  await button('全屏').click()
  await expect(button('退出全屏')).toBeVisible()
  await expect(button('窗口置顶')).toHaveCount(0)
  await button('返回').click()
  await expect(playFilm).toBeVisible()
  await page.evaluate(() => window.finishExit())
  await expect.poll(() => page.evaluate(() => window.windowChanges.slice(4))).toEqual([
    ['full', true], ['full', false], ['focus'],
  ])
  await button('设置').click()
  await page.keyboard.press('Meta+BracketLeft')
  await expect(playFilm).toBeVisible()
})

test('desktop 同时下载支持无限制预设且刷新恢复，存储与缓存清理安全释放且保留收藏与离线下载', async (t) => {
  const { page, button } = await openApp(t, 'desktop')
  const posted = []
  await page.route('**/downloads', (route) => {
    const request = route.request()
    if (request.method() === 'POST') posted.push(request.postDataJSON())
    return route.fulfill({ json: [] })
  })
  const saved = {
    ...singleQualityFilm,
    title: '深海来客',
    source: { kind: 'cms', name: '示例片源', url: 'https://demo.invalid/api.php/provide/vod/' },
  }
  await seedLibrary(page, {
    favorites: [saved],
    history: [{ film: saved, line: 0, ep: 0, time: 42, duration: 120 }],
  })
  await page.addInitScript(() => {
    let cacheBytes = 71_512_883
    const downloadsBytes = 1_524_713_390
    const prev = window.__TAURI_INTERNALS__.invoke
    window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
      if (cmd === 'storage_usage') return { cacheBytes, downloadsBytes }
      if (cmd === 'clear_cache') {
        const freedBytes = cacheBytes
        cacheBytes = 0
        return { freedBytes, usage: { cacheBytes, downloadsBytes } }
      }
      return prev(cmd, args)
    }
  })
  await page.reload()

  await button('设置').click()
  const selected = page.getByRole('combobox', { name: '同时下载', exact: true })
  await chooseSelect(page, selected, '无限制')
  await expect.poll(() => posted).toContainEqual({ action: 'concurrency', limit: null })
  await expect(selected).toHaveText('无限制')

  const overview = page.getByLabel('本地存储空间概览')
  await overview.scrollIntoViewIfNeeded()
  await expect(overview).toContainText('离线下载 1.42 GB')
  await expect(overview).toContainText('应用缓存 68.2 MB')

  const scroller = page.locator('.scroll.overlay-page').last()
  const scrollBefore = await scroller.evaluate((el) => el.scrollTop)
  await button('清理缓存').click()
  await expect(page.getByRole('status').filter({ hasText: '已清理 68.2 MB 缓存' })).toBeVisible()
  await expect(overview).toContainText('应用缓存 0 B')
  await expect(overview).toContainText('离线下载 1.42 GB')
  expect(Math.abs((await scroller.evaluate((el) => el.scrollTop)) - scrollBefore)).toBeLessThanOrEqual(2)

  await button('管理下载').click()
  await expect(page.getByRole('heading', { name: '下载管理' })).toBeVisible()
  await button('返回设置').click()

  await button('我的收藏').click()
  await expect(button('播放 深海来客')).toBeVisible()
  await button('观看历史').click()
  await expect(button('播放 深海来客')).toBeVisible()

  posted.length = 0
  await page.reload()
  await button('设置').click()
  await expect.poll(() => posted).toEqual([{ action: 'concurrency', limit: null }])
  await expect(selected).toHaveText('无限制')
})

test('web 苹果物理弹簧开关支持按压弹性拉长、点击弹簧切换、横向拖动拨动与键盘操作', async (t) => {
  const { page, button } = await openApp(t)
  await button('设置').click()
  const sw = page.getByRole('switch', { name: '自动播放下一集' })
  const thumb = sw.locator('span').first()
  await expect(sw).toHaveAttribute('aria-checked', 'true')
  const restWidth = (await thumb.boundingBox()).width
  expect(Math.round(restWidth)).toBe(22)

  const box = await sw.boundingBox()
  await expect
    .poll(async () => Math.abs((box.x + box.width) - ((await thumb.boundingBox()).x + (await thumb.boundingBox()).width) - 2))
    .toBeLessThan(0.8)

  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await expect.poll(async () => (await thumb.boundingBox()).width).toBeGreaterThan(24)
  await page.mouse.up()
  await expect(sw).toHaveAttribute('aria-checked', 'false')
  await expect.poll(async () => Math.round((await thumb.boundingBox()).width)).toBe(22)
  await expect
    .poll(async () => Math.abs((await thumb.boundingBox()).x - box.x - 2))
    .toBeLessThan(0.8)

  await page.mouse.move(box.x + 12, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width - 6, box.y + box.height / 2, { steps: 6 })
  await page.mouse.up()
  await expect(sw).toHaveAttribute('aria-checked', 'true')

  await sw.focus()
  await page.keyboard.press('Space')
  await expect(sw).toHaveAttribute('aria-checked', 'false')
})

test('web 统一编辑默认预置片源并持久化，公开档案库编辑时地址只读', async (t) => {
  const { page, button } = await openApp(t)
  const firstCms = defaultSources.find((s) => s.kind === 'cms' && s.enabled)
  const fixedArchive = defaultSources.find((s) => s.kind === 'archive' || s.kind === 'nasa')
  expect(firstCms).toBeTruthy()
  expect(fixedArchive).toBeTruthy()

  await page.route('**/api/search', (route) => route.fulfill({ json: [] }))
  await page.route('**/api/sources/probe', (route) => {
    const body = route.request().postDataJSON()
    return route.fulfill({
      json: {
        url: body.url,
        probedAt: Math.floor(Date.now() / 1000),
        categories: { 国产剧: [13] },
        parents: { 电视剧: 2 },
        childrenByParent: { '2': [13] },
      },
    })
  })

  await button('设置').click()
  await button('管理片源').click()

  await expect(page.getByRole('heading', { name: '内置片源' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '我的片源' })).toHaveCount(0)
  const rows = page.locator('.source-list .source-row')
  await expect(rows).toHaveCount(defaultSources.length)

  const cmsRow = rows.filter({ has: page.getByRole('switch', { name: firstCms.name }) })
  await expect(cmsRow).toContainText(`点播 · 大陆直连 · ${new URL(firstCms.url).hostname}`)
  await expect(cmsRow.locator('.source-proxy-badge')).toHaveCount(0)

  await page.getByRole('button', { name: '编辑 ' + firstCms.name, exact: true }).click()
  const editDialog = page.getByRole('dialog')
  await expect(editDialog.getByRole('heading', { name: '编辑片源' })).toBeVisible()
  const nameInput = editDialog.getByLabel('片源名称', { exact: true })
  await expect(nameInput).toBeFocused()
  await nameInput.fill('自编辑主力源')
  await editDialog.getByLabel('片源地址', { exact: true }).fill('https://edited-cms.example.org/api.php/provide/vod/')
  await editDialog.getByRole('group', { name: '网络访问' }).getByRole('button', { name: '需代理（无法直连）' }).click()
  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click()
  await expect(editDialog).toHaveCount(0)

  const editedRow = rows.filter({ has: page.getByRole('switch', { name: '自编辑主力源' }) })
  await expect(editedRow.locator('.source-proxy-badge')).toHaveText('需代理')
  await expect(editedRow).toContainText('点播 · edited-cms.example.org')
  await expect(editedRow).toContainText('中国大陆无法直连，需代理网络或海外节点访问')

  await page.getByRole('group', { name: '筛选条件' }).getByRole('button', { name: '仅搜索', exact: true }).click()
  await page.getByRole('button', { name: '编辑 ' + fixedArchive.name, exact: true }).click()
  const archiveDialog = page.getByRole('dialog')
  await expect(archiveDialog).toContainText('公开档案库（固定接口）')
  const archiveUrl = archiveDialog.getByLabel('片源地址', { exact: true })
  await expect(archiveUrl).toHaveAttribute('readonly', '')
  await expect(archiveUrl).toHaveValue(fixedArchive.url)
  await archiveDialog.getByLabel('片源名称', { exact: true }).fill('我的档案库')
  await archiveDialog.getByRole('group', { name: '网络访问' }).getByRole('button', { name: '正常（大陆直连）' }).click()
  await archiveDialog.getByRole('button', { name: '保存修改', exact: true }).click()
  await expect(archiveDialog).toHaveCount(0)

  await page.goto(testOrigin)
  await button('设置').click()
  await button('管理片源').click()
  const persistedCms = page.locator('.source-list .source-row').filter({ has: page.getByRole('switch', { name: '自编辑主力源' }) })
  await expect(persistedCms.locator('.source-proxy-badge')).toHaveText('需代理')
  await expect(persistedCms).toContainText('edited-cms.example.org')
  const persistedArchive = page.locator('.source-list .source-row').filter({ has: page.getByRole('switch', { name: '我的档案库' }) })
  await expect(persistedArchive).toContainText(`仅搜索 · 大陆直连 · ${new URL(fixedArchive.url).hostname}`)
  await expect(persistedArchive.locator('.source-proxy-badge')).toHaveCount(0)
})

test('web 移除默认片源可撤销，恢复默认支持增量补充与重置列表', async (t) => {
  const { page, button } = await openApp(t)
  const target = defaultSources.find((s) => s.kind === 'cms' && s.enabled)
  expect(target).toBeTruthy()

  await page.route('**/api/search', (route) => route.fulfill({ json: [] }))
  await page.route('**/api/sources/probe', (route) => {
    const body = route.request().postDataJSON()
    return route.fulfill({
      json: {
        url: body.url,
        probedAt: Math.floor(Date.now() / 1000),
        categories: { 国产剧: [13] },
        parents: { 电视剧: 2 },
        childrenByParent: { '2': [13] },
      },
    })
  })

  await button('设置').click()
  await button('管理片源').click()
  const rows = page.locator('.source-list .source-row')

  await button('添加片源').click()
  const addDialog = page.getByRole('dialog')
  await addDialog.getByLabel('片源名称', { exact: true }).fill('私藏点播')
  await addDialog.getByLabel('片源地址', { exact: true }).fill('https://private-vod.example.org/api.php/provide/vod/')
  await addDialog.getByRole('button', { name: '验证并添加', exact: true }).click()
  await expect(addDialog).toHaveCount(0)
  await expect(rows).toHaveCount(defaultSources.length + 1)

  await page.getByRole('button', { name: '移除 ' + target.name, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '确认移除', exact: true }).click()
  await expect(page.getByRole('switch', { name: target.name })).toHaveCount(0)
  await page.locator('.toast').getByRole('button', { name: '撤销', exact: true }).click()
  await expect(page.getByRole('switch', { name: target.name })).toBeVisible()

  await page.getByRole('button', { name: '移除 ' + target.name, exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '确认移除', exact: true }).click()
  await expect(rows).toHaveCount(defaultSources.length)

  await button('恢复默认').click()
  const restoreDialog = page.getByRole('dialog')
  await expect(restoreDialog.getByRole('button', { name: '重置为默认列表', exact: true })).toBeVisible()
  await restoreDialog.getByRole('button', { name: '补充缺失默认片源 (1)', exact: true }).click()
  await expect(restoreDialog).toHaveCount(0)
  await expect(rows).toHaveCount(defaultSources.length + 1)
  await expect(page.getByRole('switch', { name: target.name })).toBeVisible()
  await expect(page.getByRole('switch', { name: '私藏点播' })).toBeVisible()

  await button('恢复默认').click()
  const resetDialog = page.getByRole('dialog')
  await expect(resetDialog.getByRole('button', { name: /补充缺失默认片源/ })).toHaveCount(0)
  await resetDialog.getByRole('button', { name: '确认重置', exact: true }).click()
  await expect(resetDialog).toHaveCount(0)
  await expect(rows).toHaveCount(defaultSources.length)
  await expect(page.getByRole('switch', { name: '私藏点播' })).toHaveCount(0)
})

test('web 片源筛选、代理状态提示、代理源免阻断保存与直连跳过验证保存', async (t) => {
  const { page, button } = await openApp(t)
  const directDefaults = defaultSources.filter((s) => (s.access ?? 'direct') === 'direct')
  const proxyDefaults = defaultSources.filter((s) => s.access === 'proxy')
  const firstDisabledProxy = proxyDefaults.find((s) => !s.enabled)
  expect(directDefaults.length).toBeGreaterThan(0)
  expect(firstDisabledProxy).toBeTruthy()

  await page.route('**/api/search', (route) => route.fulfill({ status: 502, body: '连接片源超时' }))
  await page.route('**/api/sources/probe', (route) => route.fulfill({ status: 502, body: '连接片源超时' }))

  await button('设置').click()
  await button('管理片源').click()
  const filters = page.getByRole('group', { name: '筛选条件' })
  const rows = page.locator('.source-list .source-row')

  await filters.getByRole('button', { name: '大陆直连', exact: true }).click()
  await expect(rows).toHaveCount(directDefaults.length)
  await expect(page.locator('.source-list .source-proxy-badge')).toHaveCount(0)

  await filters.getByRole('button', { name: '需代理', exact: true }).click()
  await expect(rows).toHaveCount(proxyDefaults.length)
  await expect(page.locator('.source-list .source-proxy-badge')).toHaveCount(proxyDefaults.length)
  await expect(rows.first()).toContainText('中国大陆无法直连，需代理网络或海外节点访问')

  await page.getByRole('switch', { name: firstDisabledProxy.name }).click()
  await expect(page.locator('.toast')).toContainText(
    `已启用「${firstDisabledProxy.name}」· 中国大陆需通过代理网络访问`,
  )
  await expect(page.locator('.source-toolbar')).toContainText('含 1 个需代理')

  await button('添加片源').click()
  const proxyDialog = page.getByRole('dialog')
  await expect(proxyDialog.getByLabel('片源地址', { exact: true })).toBeFocused()
  await proxyDialog.getByLabel('片源名称', { exact: true }).fill('海外专线')
  await proxyDialog.getByLabel('片源地址', { exact: true }).fill('https://overseas-proxy.example.org/api.php/provide/vod/')
  await proxyDialog.getByRole('group', { name: '网络访问' }).getByRole('button', { name: '需代理（无法直连）' }).click()
  await proxyDialog.getByRole('button', { name: '测试连接', exact: true }).click()
  await expect(proxyDialog.getByRole('status')).toContainText('连接失败')
  await proxyDialog.getByRole('button', { name: '添加片源', exact: true }).click()
  await expect(proxyDialog).toHaveCount(0)

  const addedProxy = rows.filter({ has: page.getByRole('switch', { name: '海外专线' }) })
  await expect(addedProxy.locator('.source-proxy-badge')).toHaveText('需代理')

  await button('添加片源').click()
  const directDialog = page.getByRole('dialog')
  await directDialog.getByLabel('片源名称', { exact: true }).fill('临时直连源')
  await directDialog.getByLabel('片源地址', { exact: true }).fill('https://flaky-direct.example.org/api.php/provide/vod/')
  await directDialog.getByRole('button', { name: '验证并添加', exact: true }).click()
  await expect(directDialog.getByRole('alert')).toBeVisible()
  await directDialog.getByRole('button', { name: '跳过验证并保存', exact: true }).click()
  await expect(directDialog).toHaveCount(0)

  const addedDirect = rows.filter({ has: page.getByRole('switch', { name: '临时直连源' }) })
  await expect(addedDirect).toContainText('点播 · 大陆直连 · flaky-direct.example.org')
})

test('web Dexie v2 升级至 v3 自动清理旧片源键并保留用户设置与收藏', async (t) => {
  activeApp = {
    desktop: false,
    api: '/api',
    dist: new URL('../apps/web/dist/', import.meta.url),
    streamHandler: null,
  }
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const page = await context.newPage()
  t.after(async () => {
    activeApp.streamHandler = null
    await context.close()
  })

  await page.goto(testOrigin + '/manifest.webmanifest')
  const savedFav = { ...singleQualityFilm, title: '升级保留收藏' }
  await page.evaluate(
    async ({ fav, disabledUrl }) => {
      await new Promise((resolve, reject) => {
        const req = indexedDB.open('kuritv', 20)
        req.onupgradeneeded = () => {
          req.result.createObjectStore('kv', { keyPath: 'key' })
        }
        req.onerror = () => reject(req.error)
        req.onsuccess = () => {
          const db = req.result
          const tx = db.transaction('kv', 'readwrite')
          const store = tx.objectStore('kv')
          store.put({
            key: 'kuritv.sources',
            value: [{ name: '旧格式源', kind: 'cms', url: 'https://legacy.example.org/vod', custom: true }],
          })
          store.put({ key: 'kuritv.disabled', value: [disabledUrl] })
          store.put({
            key: 'kuritv.settings',
            value: { speed: 1.5, autoNext: false, resume: true, remember: true, rememberSearch: true },
          })
          store.put({ key: 'kuritv.favorites', value: [fav] })
          tx.oncomplete = () => {
            db.close()
            resolve()
          }
          tx.onabort = () => {
            db.close()
            reject(tx.error)
          }
        }
      })
    },
    { fav: savedFav, disabledUrl: defaultSources[0].url },
  )

  await page.goto(testOrigin)
  await page.getByRole('navigation', { name: '影视分类' }).waitFor()

  const snapshot = await page.evaluate(async () => {
    const req = indexedDB.open('kuritv')
    const db = await new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
    try {
      const tx = db.transaction('kv', 'readonly')
      const keys = await new Promise((resolve, reject) => {
        const all = tx.objectStore('kv').getAllKeys()
        all.onsuccess = () => resolve(all.result)
        all.onerror = () => reject(all.error)
      })
      return { version: db.version, keys }
    } finally {
      db.close()
    }
  })

  expect(snapshot.version).toBe(30)
  expect(snapshot.keys).not.toContain('kuritv.disabled')
  expect(snapshot.keys).not.toContain('kuritv.sources')
  expect(snapshot.keys).toContain('kuritv.settings')
  expect(snapshot.keys).toContain('kuritv.favorites')

  await page.getByRole('button', { name: '我的收藏', exact: true }).click()
  await expect(page.getByRole('button', { name: '播放 升级保留收藏', exact: true })).toBeVisible()

  await page.getByRole('button', { name: '设置', exact: true }).click()
  await expect(page.getByRole('combobox', { name: '默认倍速', exact: true })).toHaveText('1.5×')
  await page.getByRole('button', { name: '管理片源', exact: true }).click()
  await expect(page.locator('.source-list .source-row')).toHaveCount(defaultSources.length)
  await expect(page.getByRole('switch', { name: '旧格式源' })).toHaveCount(0)
  const firstEnabled = defaultSources.find((s) => s.enabled)
  await expect(page.getByRole('switch', { name: firstEnabled.name })).toHaveAttribute('aria-checked', 'true')
})

test('desktop 应用内更新支持检查、跳过版本、下载进度、覆盖安装重启与错误回退；web 端隐藏更新控件', async (t) => {
  const { page, button } = await openApp(t, 'desktop', { updaterMode: 'available' })
  await seedLibrary(page, {
    settings: {
      autoNext: true,
      resume: true,
      remember: true,
      rememberSearch: true,
      speed: 1,
      autoCheckUpdates: false,
      autoDownloadUpdates: false,
    },
  })
  await page.reload()

  await button('设置').click()
  const about = page.locator('[data-settings-section="about"]')
  await expect(about).toContainText(`桌面端 · v${appVersion}`)
  await expect(page.getByRole('switch', { name: '自动检查更新' })).toHaveAttribute('aria-checked', 'false')
  await expect(page.getByRole('switch', { name: '自动下载新版本' })).toHaveAttribute('aria-checked', 'false')

  const check = about.getByRole('button', { name: '检查更新' })
  const actionStyle = (el) => {
    const { backgroundColor, borderWidth, boxShadow, width, height, paddingInline } = getComputedStyle(el)
    return { backgroundColor, borderWidth, boxShadow, width, height, paddingInline }
  }
  expect(await check.evaluate(actionStyle)).toEqual(await button('清理缓存').evaluate(actionStyle))
  await check.hover()
  await expect(check).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await check.click()
  const dialog = page.getByRole('dialog', { name: '发现新版本' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText(`v${appVersion}`)
  await expect(dialog).toContainText(`v${nextVersion}`)
  await expect(dialog).toContainText('支持应用内版本检测与签名校验')

  await dialog.getByRole('button', { name: '稍后' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(button('设置').locator('.dot')).toHaveCount(1)

  await about.getByRole('button', { name: '查看更新' }).click()
  await page.getByRole('dialog', { name: '发现新版本' }).getByRole('button', { name: '跳过此版本' }).click()
  await expect(page.getByRole('dialog', { name: '发现新版本' })).toHaveCount(0)
  await expect(button('设置').locator('.dot')).toHaveCount(0)

  await about.getByRole('button', { name: '查看更新' }).click()
  await expect(page.getByRole('dialog', { name: '发现新版本' })).toBeVisible()
  await page.getByRole('button', { name: '下载更新' }).click()

  const readyDialog = page.getByRole('dialog', { name: '更新已就绪' })
  await expect(readyDialog).toBeVisible()
  await expect(readyDialog).toContainText('已完成下载并通过数字签名校验')
  await readyDialog.getByRole('button', { name: '稍后重启' }).click()
  await expect(readyDialog).toHaveCount(0)
  await expect(button('设置').locator('.dot')).toHaveCount(1)
  await about.getByRole('button', { name: '重启并更新' }).click()
  const calls = await page.evaluate(() => window.__KURITV_UPDATER_TEST__.calls)
  expect(calls).toEqual(['check', 'download', 'install'])

  const errApp = await openApp(t, 'desktop', { updaterMode: 'download-error' })
  await seedLibrary(errApp.page, {
    settings: {
      autoNext: true,
      resume: true,
      remember: true,
      rememberSearch: true,
      speed: 1,
      autoCheckUpdates: false,
      autoDownloadUpdates: false,
    },
  })
  await errApp.page.reload()
  await errApp.button('设置').click()
  await errApp.page.locator('[data-settings-section="about"]').getByRole('button', { name: '检查更新' }).click()
  await errApp.page.getByRole('button', { name: '下载更新' }).click()
  const errDialog = errApp.page.getByRole('dialog', { name: '应用更新' })
  await expect(errDialog).toContainText('更新包签名校验未通过')
  await errDialog.getByRole('button', { name: '前往发布页' }).click()
  expect(await errApp.page.evaluate(() => window.__KURITV_UPDATER_TEST__.calls)).toEqual([
    'check',
    'download',
    'open_releases',
  ])

  const webApp = await openApp(t, 'web')
  await webApp.button('设置').click()
  const webAbout = webApp.page.locator('[data-settings-section="about"]')
  await expect(webAbout).toContainText(`网页端 · v${appVersion}`)
  await expect(webAbout.getByRole('button', { name: '检查更新' })).toHaveCount(0)
  await expect(webApp.page.getByRole('switch', { name: '自动检查更新' })).toHaveCount(0)
})

test('desktop 后台推送更新就绪时显示角标与轻提示，可一键打开更新详情', async (t) => {
  const { page, button } = await openApp(t, 'desktop', { updaterMode: 'available' })
  await page.evaluate(
    ({ currentVersion, version }) => {
      window.__KURITV_UPDATER_TEST__.emitState({
        currentVersion,
        configured: true,
        phase: 'ready',
        release: {
          version,
          currentVersion,
          pubDate: '2026-12-30T00:00:00Z',
          notes: '- 修复若干播放问题',
        },
        progress: { downloadedBytes: 10_000_000, totalBytes: 10_000_000 },
        releaseUrl: 'https://github.com/ninja0404/KuriTV/releases',
      })
    },
    { currentVersion: appVersion, version: nextVersion },
  )
  await expect(button('设置').locator('.dot')).toHaveCount(1)
  const toast = page.getByRole('status').filter({ hasText: `新版本 v${nextVersion} 已下载就绪，重启后生效` })
  await expect(toast).toBeVisible()
  await toast.getByRole('button', { name: '查看更新' }).click()
  await expect(page.getByRole('dialog', { name: '更新已就绪' })).toBeVisible()
})

test('web 片源列表三态总控开关纵轴对齐、作用域隔离、单行反向联动、原子撤销与无障碍合规', async (t) => {
  const { page, button } = await openApp(t)
  const directDefaults = defaultSources.filter((s) => (s.access ?? 'direct') === 'direct')
  const proxyDefaults = defaultSources.filter((s) => s.access === 'proxy')
  const initialDirectEnabled = directDefaults.filter((s) => s.enabled)
  const initialDirectDisabled = directDefaults.filter((s) => !s.enabled)
  expect(initialDirectEnabled.length).toBeGreaterThan(0)
  expect(initialDirectDisabled.length).toBeGreaterThan(0)
  expect(proxyDefaults.length).toBeGreaterThan(0)

  await button('设置').click()
  await button('管理片源').click()

  const header = page.locator('.source-list .source-list-header')
  await expect(header).toBeVisible()
  await expect(header).toContainText(`全部片源 · 已启用 ${initialDirectEnabled.length} / ${defaultSources.length}`)
  await expect(header.getByRole('button', { name: '全部启用' })).toHaveCount(0)
  await expect(header.getByRole('button', { name: '全部关闭' })).toHaveCount(0)

  const master = header.getByRole('checkbox')
  const firstRowSwitch = page.locator('.source-list .source-row').first().getByRole('switch')
  const masterBox = await master.boundingBox()
  const rowSwitchBox = await firstRowSwitch.boundingBox()
  expect(Math.abs(masterBox.x - rowSwitchBox.x)).toBeLessThan(1)
  expect(Math.abs(masterBox.width - rowSwitchBox.width)).toBeLessThan(1)

  const filters = page.getByRole('group', { name: '筛选条件' })
  await filters.getByRole('button', { name: '大陆直连', exact: true }).click()
  await expect(header).toContainText(`大陆直连 · 已启用 ${initialDirectEnabled.length} / ${directDefaults.length}`)
  await expect(master).toHaveAttribute('aria-checked', 'mixed')
  await expect(master).toHaveAttribute('aria-label', `启用当前全部 ${directDefaults.length} 个片源`)

  const axeMixed = await new AxeBuilder({ page })
    .include('.library')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze()
  expect(axeMixed.violations).toEqual([])

  await master.click()
  await expect(master).toHaveAttribute('aria-checked', 'true')
  await expect(master).toHaveAttribute('aria-label', `关闭当前全部 ${directDefaults.length} 个片源`)
  await expect(header).toContainText(`大陆直连 · 已启用 ${directDefaults.length} / ${directDefaults.length}`)
  await expect(page.locator('.toast')).toContainText(`已启用「大陆直连」全部 ${directDefaults.length} 个片源`)
  await expect(page.getByRole('switch', { name: initialDirectDisabled[0].name })).toHaveAttribute('aria-checked', 'true')

  await filters.getByRole('button', { name: '需代理', exact: true }).click()
  await expect(header).toContainText(`需代理 · 已启用 0 / ${proxyDefaults.length}`)
  await expect(master).toHaveAttribute('aria-checked', 'false')

  await filters.getByRole('button', { name: '大陆直连', exact: true }).click()
  await page.locator('.toast').getByRole('button', { name: '撤销', exact: true }).click()
  await expect(master).toHaveAttribute('aria-checked', 'mixed')
  await expect(header).toContainText(`大陆直连 · 已启用 ${initialDirectEnabled.length} / ${directDefaults.length}`)
  await expect(page.getByRole('switch', { name: initialDirectEnabled[0].name })).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('switch', { name: initialDirectDisabled[0].name })).toHaveAttribute('aria-checked', 'false')

  await master.click()
  await expect(master).toHaveAttribute('aria-checked', 'true')
  await master.click()
  await expect(master).toHaveAttribute('aria-checked', 'false')
  await expect(header).toContainText(`大陆直连 · 已启用 0 / ${directDefaults.length}`)
  await expect(page.locator('.toast')).toContainText(`已关闭「大陆直连」全部 ${directDefaults.length} 个片源`)

  await page.getByRole('switch', { name: directDefaults[0].name }).click()
  await expect(master).toHaveAttribute('aria-checked', 'mixed')
  await expect(header).toContainText(`大陆直连 · 已启用 1 / ${directDefaults.length}`)

  await page.locator('.toast').getByRole('button', { name: '撤销', exact: true }).click()
  await expect(master).toHaveAttribute('aria-checked', 'true')
  await expect(header).toContainText(`大陆直连 · 已启用 ${directDefaults.length} / ${directDefaults.length}`)

  await filters.getByRole('button', { name: '需代理', exact: true }).click()
  await master.click()
  await expect(master).toHaveAttribute('aria-checked', 'true')
  await expect(page.locator('.toast')).toContainText(
    `已启用「需代理」全部 ${proxyDefaults.length} 个片源（含 ${proxyDefaults.length} 个需代理，大陆需通过代理网络访问）`,
  )
  await page.locator('.toast').getByRole('button', { name: '撤销', exact: true }).click()
  await expect(master).toHaveAttribute('aria-checked', 'false')

  for (const viewport of [
    { width: 880, height: 600 },
    { width: 500, height: 700 },
  ]) {
    await page.setViewportSize(viewport)
    const narrowMasterBox = await master.boundingBox()
    const narrowRowBox = await page.locator('.source-list .source-row').first().getByRole('switch').boundingBox()
    expect(Math.abs(narrowMasterBox.x - narrowRowBox.x)).toBeLessThan(1)
    expect(narrowMasterBox.x + narrowMasterBox.width).toBeLessThanOrEqual(viewport.width)
  }

  await page.setViewportSize({ width: 1280, height: 720 })
  await filters.getByRole('button', { name: '全部', exact: true }).click()
  const searchTarget = directDefaults[0]
  await page.getByRole('searchbox', { name: '筛选片源' }).fill(searchTarget.name)
  await expect(header).toContainText('筛选结果 · 已启用 1 / 1')
  await expect(master).toHaveAttribute('aria-checked', 'true')
  await master.click()
  await expect(header).toContainText('筛选结果 · 已启用 0 / 1')
  await expect(page.locator('.toast')).toContainText('已关闭当前 1 个片源')
  await page.locator('.toast').getByRole('button', { name: '撤销', exact: true }).click()
  await expect(header).toContainText('筛选结果 · 已启用 1 / 1')
})

test('web 按需代理分类一键检测流式更新、展示延迟与红色异常且绝不关闭失败开关并会话内保留', async (t) => {
  const { page, button, mountCheckStream } = await openApp(t)
  const proxyDefaults = defaultSources.filter((s) => s.access === 'proxy')
  const failSource = proxyDefaults.find((s) => s.kind === 'cms' || s.kind === 'm3u')
  const okSource = proxyDefaults.find((s) => s.url !== failSource?.url)
  expect(failSource).toBeTruthy()
  expect(okSource).toBeTruthy()

  const requests = []
  const gate = Promise.withResolvers()
  await mountCheckStream(async (payload, emit, signal) => {
    requests.push(payload.sources.map((s) => s.url))
    emit('result', { url: okSource.url, ok: true, latencyMs: 128 })
    await gate.promise
    if (signal.aborted) return
    let okCount = 1
    let failCount = 0
    for (const item of payload.sources) {
      if (item.url === okSource.url) continue
      if (item.url === failSource.url) {
        failCount += 1
        emit('result', { url: item.url, ok: false, latencyMs: 310, error: '上游 502 网关超时' })
      } else {
        okCount += 1
        emit('result', { url: item.url, ok: true, latencyMs: 95 })
      }
    }
    emit('done', { total: payload.sources.length, ok: okCount, failed: failCount })
  })

  await button('设置').click()
  await button('管理片源').click()
  const filters = page.getByRole('group', { name: '筛选条件' })
  await filters.getByRole('button', { name: '需代理', exact: true }).click()

  const failSwitch = page.getByRole('switch', { name: failSource.name })
  await failSwitch.click()
  await expect(failSwitch).toHaveAttribute('aria-checked', 'true')

  const header = page.locator('.source-list .source-list-header')
  const okRow = page.locator('.source-list .source-row').filter({ has: page.getByRole('switch', { name: okSource.name }) })
  const failRow = page.locator('.source-list .source-row').filter({ has: failSwitch })

  try {
    await header.getByRole('button', { name: '一键检测', exact: true }).click()
    await expect(okRow).toContainText('可用 · 128 ms')
    await expect(failRow).toContainText('检测中…')
    await expect(failRow.getByRole('button', { name: '检测 ' + failSource.name, exact: true })).toHaveClass(/source-checking/)
    await expect(header).toContainText(`检测中 1/${proxyDefaults.length}`)
    await expect(header.getByRole('button', { name: '停止检测', exact: true })).toBeVisible()
  } finally {
    gate.resolve()
  }

  await expect(header.getByRole('button', { name: '一键检测', exact: true })).toBeVisible()
  await expect(header).toContainText('1 个异常')
  await expect(failRow.locator('.source-error-badge')).toHaveText('不可用')
  await expect(failRow.locator('.source-error-badge')).toHaveAttribute('data-tip', '上游 502 网关超时')
  const errorLine = failRow.locator('.source-health-error')
  await expect(errorLine).toHaveText('检测失败：上游 502 网关超时')
  await expect(errorLine).toHaveCSS('color', 'rgb(255, 158, 138)')
  await expect(failSwitch).toHaveAttribute('aria-checked', 'true')

  expect(requests).toHaveLength(1)
  expect(requests[0]).toEqual(proxyDefaults.map((s) => s.url))

  const axeError = await new AxeBuilder({ page })
    .include('.library')
    .withTags(['wcag2a', 'wcag2aa'])
    .analyze()
  expect(axeError.violations).toEqual([])

  await filters.getByRole('button', { name: '全部', exact: true }).click()
  await filters.getByRole('button', { name: '需代理', exact: true }).click()
  await expect(okRow).toContainText('可用 · 128 ms')
  await expect(errorLine).toHaveText('检测失败：上游 502 网关超时')

  await button('返回设置').click()
  await button('管理片源').click()
  await filters.getByRole('button', { name: '需代理', exact: true }).click()
  await expect(okRow).toContainText('可用 · 128 ms')
  await expect(failRow.locator('.source-health-error')).toHaveText('检测失败：上游 502 网关超时')

  await page.getByRole('button', { name: '编辑 ' + failSource.name, exact: true }).click()
  const editDialog = page.getByRole('dialog')
  await editDialog.getByLabel('片源地址', { exact: true }).fill('https://repaired-proxy.example.org/api.php/provide/vod/')
  await editDialog.getByRole('button', { name: '保存修改', exact: true }).click()
  await expect(editDialog).toHaveCount(0)
  await expect(failRow.locator('.source-health-error')).toHaveCount(0)
  await expect(failRow.locator('.source-error-badge')).toHaveCount(0)
})

test('web 单源检测仅请求单条且支持取消，全部范围批量检测支持停止并干净中止流', async (t) => {
  const { page, button, mountCheckStream } = await openApp(t)
  const target = defaultSources[0]
  const second = defaultSources[1]
  const requests = []
  let singleAborted = false
  let batchAborted = false

  await mountCheckStream(async (payload, emit, signal) => {
    requests.push(payload.sources.map((s) => s.url))
    if (payload.sources.length === 1 && payload.sources[0].url === target.url) {
      emit('result', { url: payload.sources[0].url, ok: true, latencyMs: 64 })
      emit('done', { total: 1, ok: 1, failed: 0 })
      return
    }
    if (payload.sources.length === 1 && payload.sources[0].url === second.url) {
      await new Promise((resolve) => {
        if (signal.aborted) {
          singleAborted = true
          resolve()
          return
        }
        signal.addEventListener(
          'abort',
          () => {
            singleAborted = true
            resolve()
          },
          { once: true },
        )
      })
      return
    }
    emit('result', { url: payload.sources[0].url, ok: true, latencyMs: 55 })
    await new Promise((resolve) => {
      if (signal.aborted) {
        batchAborted = true
        resolve()
        return
      }
      signal.addEventListener(
        'abort',
        () => {
          batchAborted = true
          resolve()
        },
        { once: true },
      )
    })
  })

  await button('设置').click()
  await button('管理片源').click()

  const firstRow = page.locator('.source-list .source-row').filter({ has: page.getByRole('switch', { name: target.name }) })
  const secondRow = page.locator('.source-list .source-row').filter({ has: page.getByRole('switch', { name: second.name }) })

  await page.getByRole('button', { name: '检测 ' + target.name, exact: true }).click()
  await expect(firstRow).toContainText('可用 · 64 ms')
  await expect(secondRow).not.toContainText('可用 ·')
  expect(requests).toEqual([[target.url]])

  const secondCheckBtn = page.getByRole('button', { name: '检测 ' + second.name, exact: true })
  await secondCheckBtn.click()
  await expect(secondRow).toContainText('检测中…')
  await expect(secondCheckBtn).toHaveClass(/source-checking/)
  await secondCheckBtn.click()
  await expect.poll(() => singleAborted).toBe(true)
  await expect(secondRow).not.toContainText('检测中…')
  await expect(secondCheckBtn).not.toHaveClass(/source-checking/)

  const header = page.locator('.source-list .source-list-header')
  await header.getByRole('button', { name: '一键检测', exact: true }).click()
  await expect(header).toContainText(`检测中 1/${defaultSources.length}`)
  await expect(firstRow).toContainText('可用 · 55 ms')
  await expect(secondRow).toContainText('检测中…')

  await header.getByRole('button', { name: '停止检测', exact: true }).click()
  await expect.poll(() => batchAborted).toBe(true)
  await expect(header.getByRole('button', { name: '一键检测', exact: true })).toBeVisible()
  await expect(header).not.toContainText('检测中')
  await expect(firstRow).toContainText('可用 · 55 ms')
  await expect(secondRow).not.toContainText('检测中…')
  await expect(page.locator('.source-checking')).toHaveCount(0)
  expect(requests).toHaveLength(3)
  expect(requests[2]).toEqual(defaultSources.map((s) => s.url))
})

test('web 电影带旧片源观看进度从频道点进播放不报未找到集数，自动选最高可播放画质并续播', async (t) => {
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  const { page, button, mountStream } = await openApp(t)
  const lowSource = {
    name: '低清源',
    kind: 'cms',
    url: 'https://low-movie.test/api.php/provide/vod/',
    enabled: true,
    builtin: false,
    categories: { 科幻: 9, 动作: 6 },
  }
  const highSource = {
    name: '高清源',
    kind: 'cms',
    url: 'https://high-movie.test/api.php/provide/vod/',
    enabled: true,
    builtin: false,
    categories: { 科幻: 9, 动作: 6 },
  }
  const oldHistoryFilm = {
    key: 'old-mud',
    title: '泥面人',
    year: '2026',
    genre: '科幻片',
    image: poster,
    summary: '',
    note: 'TC',
    source: { kind: 'cms', name: '旧片源', url: 'https://retired-movie.test/api.php/provide/vod/' },
    lines: [{ name: '高清', episodes: [{ name: 'TC', url: 'https://retired-movie.test/old.mp4' }] }],
  }
  await seedLibrary(page, {
    sources: [lowSource, highSource],
    history: [{ film: oldHistoryFilm, line: 0, ep: 0, time: 125, duration: 420 }],
  })
  await mountStream((payload, emit) => {
    payload.queries.forEach((q, index) => {
      if (q.page !== 1) {
        emit('batch', { index, kind: q.kind, url: q.url, category: q.category ?? undefined, films: [] })
        return
      }
      const isHigh = q.url === highSource.url
      emit('batch', {
        index,
        kind: q.kind,
        url: q.url,
        category: q.category ?? undefined,
        films: [
          {
            key: isHigh ? 'mud-1080' : 'mud-720',
            title: '泥面人',
            year: '2026',
            genre: '科幻片',
            image: poster,
            summary: '',
            note: isHigh ? 'HD中字' : 'HD',
            lines: [
              {
                name: isHigh ? '1080P' : '720P',
                episodes: [
                  {
                    name: isHigh ? 'HD中字' : '正片',
                    url: isHigh
                      ? 'https://high-movie.test/mud-1080.mp4'
                      : 'https://low-movie.test/mud-720.mp4',
                  },
                ],
              },
            ],
            canonical: {
              contentClass: 'feature',
              primaryKind: 'movie',
              secondaryKinds: [],
              confidence: 'high',
              genres: ['科幻'],
              regions: ['美国'],
              year: 2026,
              normTitle: '泥面人',
            },
          },
        ],
      })
    })
  })
  const playedUrls = []
  await page.route('**/api/media?*', (route) => {
    const parsed = new URL(route.request().url())
    if (parsed.searchParams.has('image')) return route.continue()
    const target = parsed.searchParams.get('url')
    if (route.request().headers().range !== 'bytes=0-131071' && target) playedUrls.push(target)
    return fulfillRangeVideo(route, clip, 'video/mp4')
  })
  await page.reload()

  await button('电影').click()
  const card = page.locator('.card').filter({ has: button('播放 泥面人') })
  await expect(card).toContainText('02:05')
  await button('播放 泥面人').click()

  await expect(page.getByText('未找到对应的集数，请重新选择')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  await expect.poll(() => playedUrls.length).toBeGreaterThan(0)
  expect(playedUrls.every((url) => url.includes('mud-1080.mp4'))).toBe(true)
  await expect.poll(() => page.locator('video').first().evaluate((v) => v.currentTime)).toBeGreaterThanOrEqual(
    120,
  )

  await page.keyboard.press('Escape')
  await expect(page.locator('video')).toHaveCount(0)
  playedUrls.length = 0
  const trailerFilm = {
    ...oldHistoryFilm,
    key: 'old-mud-trailer',
    lines: [{ name: '预告', episodes: [{ name: '预告片', url: 'https://retired-movie.test/trailer.mp4' }] }],
  }
  await seedLibrary(page, {
    sources: [lowSource, highSource],
    history: [{ film: trailerFilm, line: 0, ep: 0, time: 90, duration: 150 }],
  })
  await page.goto(new URL('/', page.url()).href)
  await button('电影').click()
  await button('播放 泥面人').click()
  await expect(page.getByText('未找到对应的集数，请重新选择')).toHaveCount(0)
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)
  await expect.poll(() => playedUrls.length).toBeGreaterThan(0)
  expect(playedUrls.every((url) => url.includes('mud-1080.mp4'))).toBe(true)
  await expect.poll(() => page.locator('video').first().evaluate((v) => v.currentTime)).toBeLessThan(15)
})

test('web 短剧默认全部入口、清晰区分全剧合集/仅1集/续播总时长，详情页支持按需查找分集', async (t) => {
  const { page, button, mountStream } = await openApp(t)
  const themedSource = {
    name: '题材合集源',
    kind: 'cms',
    url: 'https://short-themed.test/api.php/provide/vod/',
    categories: { 反转爽剧: 55 },
    enabled: true,
  }
  const generalSource = {
    name: '通用分集源',
    kind: 'cms',
    url: 'https://short-general.test/api.php/provide/vod/',
    categories: { 短剧: 46 },
    enabled: true,
  }
  const watchedCollection = {
    key: 'sd-watched',
    title: '联姻对象竟是死对头',
    year: '2026',
    genre: '反转爽剧',
    area: '中国大陆',
    cast: '一航＆余茵',
    image: poster,
    summary: '',
    note: '全集',
    source: { name: themedSource.name, kind: 'cms', url: themedSource.url, categories: themedSource.categories },
    lines: [{ name: 'wjm3u8', episodes: [{ name: '全集', url: 'https://short-themed.test/sd-watched.mp4' }] }],
    canonical: {
      contentClass: 'feature',
      primaryKind: 'short_drama',
      secondaryKinds: [],
      confidence: 'high',
      genres: ['反转爽剧'],
      regions: ['内地'],
      year: 2026,
      normTitle: '联姻对象竟是死对头',
    },
  }
  await seedLibrary(page, {
    sources: [themedSource, generalSource],
    history: [{ film: watchedCollection, line: 0, ep: 0, time: 3, duration: 8462 }],
  })

  const searchCalls = []
  await mountStream((payload, emit) => {
    if (payload.mode === 'search') {
      searchCalls.push(payload.query)
      payload.queries.forEach((q, index) => {
        if (q.url === generalSource.url && payload.query === '玩脱了，随手一撩竟是顶级大佬') {
          emit('batch', {
            index,
            kind: q.kind,
            url: q.url,
            films: [
              {
                key: 'sd-lookup-series',
                title: '玩脱了，随手一撩竟是顶级大佬',
                year: '2025',
                genre: '短剧',
                area: '内地',
                cast: '',
                image: poster,
                summary: '',
                note: '已完结',
                lines: [
                  {
                    name: 'rym3u8',
                    episodes: [
                      { name: '第01集', url: 'https://short-general.test/ep1.mp4' },
                      { name: '第02集', url: 'https://short-general.test/ep2.mp4' },
                      { name: '第03集', url: 'https://short-general.test/ep3.mp4' },
                    ],
                  },
                ],
                canonical: {
                  contentClass: 'feature',
                  primaryKind: 'short_drama',
                  secondaryKinds: [],
                  confidence: 'high',
                  genres: [],
                  regions: ['内地'],
                  year: 2025,
                  normTitle: '玩脱了，随手一撩竟是顶级大佬',
                },
              },
              {
                key: 'sd-wrong-cast',
                title: '玩脱了，随手一撩竟是顶级大佬',
                year: '2026',
                genre: '反转爽剧',
                area: '内地',
                cast: '无关演员',
                image: poster,
                summary: '',
                note: '已完结',
                lines: [
                  {
                    name: 'wrong',
                    episodes: [
                      { name: '第01集', url: 'https://short-general.test/wrong1.mp4' },
                      { name: '第02集', url: 'https://short-general.test/wrong2.mp4' },
                    ],
                  },
                ],
                canonical: {
                  contentClass: 'feature',
                  primaryKind: 'short_drama',
                  secondaryKinds: [],
                  confidence: 'high',
                  genres: ['反转爽剧'],
                  regions: ['内地'],
                  year: 2026,
                  normTitle: '玩脱了，随手一撩竟是顶级大佬',
                },
              },
            ],
          })
        } else {
          emit('batch', { index, kind: q.kind, url: q.url, films: [] })
        }
      })
      return
    }

    payload.queries.forEach((q, index) => {
      if (q.page !== 1) {
        emit('batch', { index, kind: q.kind, url: q.url, category: q.category ?? undefined, films: [] })
        return
      }
      if (q.url === themedSource.url && q.category === 55) {
        emit('batch', {
          index,
          kind: q.kind,
          url: q.url,
          category: 55,
          films: [
            watchedCollection,
            {
              key: 'sd-compiled-count',
              title: '全集带集数短剧',
              year: '2026',
              genre: '反转爽剧',
              area: '中国大陆',
              cast: '张三',
              image: poster,
              summary: '',
              note: '全84集（合全集）',
              lines: [{ name: 'wjm3u8', episodes: [{ name: '合全集', url: 'https://short-themed.test/84.mp4' }] }],
              canonical: {
                contentClass: 'feature',
                primaryKind: 'short_drama',
                secondaryKinds: [],
                confidence: 'high',
                genres: ['反转爽剧'],
                regions: ['内地'],
                year: 2026,
                normTitle: '全集带集数短剧',
              },
            },
            {
              key: 'sd-collection',
              title: '玩脱了，随手一撩竟是顶级大佬',
              year: '2026',
              genre: '反转爽剧',
              area: '中国大陆',
              cast: '左铭＆周嘉怡',
              image: poster,
              summary: '',
              note: '全集',
              lines: [{ name: 'wjm3u8', episodes: [{ name: '全集', url: 'https://short-themed.test/all.mp4' }] }],
              canonical: {
                contentClass: 'feature',
                primaryKind: 'short_drama',
                secondaryKinds: [],
                confidence: 'high',
                genres: ['反转爽剧'],
                regions: ['内地'],
                year: 2026,
                normTitle: '玩脱了，随手一撩竟是顶级大佬',
              },
            },
            {
              key: 'sd-stub',
              title: '疑似残片短剧',
              year: '2026',
              genre: '反转爽剧',
              area: '中国大陆',
              cast: '李四',
              image: poster,
              summary: '',
              note: '已完结',
              lines: [{ name: 'wjm3u8', episodes: [{ name: '第01集', url: 'https://short-themed.test/ep1.mp4' }] }],
              canonical: {
                contentClass: 'feature',
                primaryKind: 'short_drama',
                secondaryKinds: [],
                confidence: 'high',
                genres: ['反转爽剧'],
                regions: ['内地'],
                year: 2026,
                normTitle: '疑似残片短剧',
              },
            },
          ],
        })
      } else if (q.url === generalSource.url && q.category === 46) {
        emit('batch', {
          index,
          kind: q.kind,
          url: q.url,
          category: 46,
          films: [
            {
              key: 'sd-general-multi',
              title: '通用源分集短剧',
              year: '2026',
              genre: '短剧',
              area: '内地',
              cast: '王五',
              image: poster,
              summary: '',
              note: '已完结',
              lines: [
                {
                  name: 'rym3u8',
                  episodes: [
                    { name: '第01集', url: 'https://short-general.test/g1.mp4' },
                    { name: '第02集', url: 'https://short-general.test/g2.mp4' },
                  ],
                },
              ],
              canonical: {
                contentClass: 'feature',
                primaryKind: 'short_drama',
                secondaryKinds: [],
                confidence: 'high',
                genres: [],
                regions: ['内地'],
                year: 2026,
                normTitle: '通用源分集短剧',
              },
            },
          ],
        })
      } else {
        emit('batch', { index, kind: q.kind, url: q.url, category: q.category ?? undefined, films: [] })
      }
    })
  })
  await page.reload()

  await button('短剧').click()
  const filters = page.locator('.catalog-filters')
  await expect(filters.getByRole('button', { name: '题材', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(filters.getByRole('button', { name: '分集短剧' })).toHaveCount(0)

  const watchedCard = page.locator('.card').filter({ has: button('播放 联姻对象竟是死对头') })
  await expect(watchedCard.locator('.badge')).toHaveText('00:03 / 2:21:02')
  const countCard = page.locator('.card').filter({ has: button('播放 全集带集数短剧') })
  await expect(countCard.locator('.badge')).toHaveText('全84集 · 合集')
  const collectionCard = page.locator('.card').filter({ has: button('播放 玩脱了，随手一撩竟是顶级大佬') })
  await expect(collectionCard.locator('.badge')).toHaveText('全剧合集')
  const stubCard = page.locator('.card').filter({ has: button('播放 疑似残片短剧') })
  await expect(stubCard.locator('.badge')).toHaveText('仅 1 集')
  const generalCard = page.locator('.card').filter({ has: button('播放 通用源分集短剧') })
  await expect(generalCard.locator('.badge')).toHaveText('2 集')

  await stubCard.hover()
  await button('详情 疑似残片短剧').click()
  const stubDialog = page.getByRole('dialog')
  await expect(stubDialog).toContainText('当前片源仅 1 集，非完整合集')
  await stubDialog.getByRole('button', { name: '查找分集' }).click()
  await expect(stubDialog).toContainText('已查遍其他片源，暂未找到更多分集')
  await button('关闭').click()

  await collectionCard.hover()
  await button('详情 玩脱了，随手一撩竟是顶级大佬').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('全剧合集')
  await expect(dialog).toContainText('整部合并为单个长视频，暂无分集')
  await dialog.getByRole('button', { name: '查找分集' }).click()

  await expect.poll(() => searchCalls).toContain('玩脱了，随手一撩竟是顶级大佬')
  await expect(dialog.getByRole('group', { name: '播放方式' })).toBeVisible()
  await expect(dialog.locator('.episodes button')).toHaveCount(3)
  await expect(dialog.getByRole('button', { name: '第03集' })).toBeVisible()
})

test('web 播放页按键调音量与静音在画面上方居中显示音量提示并自动收起', async (t) => {
  const { page, button } = await openApp(t)
  const clip = await readFile(new URL('./fixtures/seek.mp4', import.meta.url))
  await seedLibrary(page, {
    favorites: [
      {
        ...multiQualityFilm,
        source: { kind: 'link', name: '网络视频', url: '' },
        lines: [{ name: '网络视频', episodes: [{ name: '正片', url: 'https://video.test/volume.mp4' }] }],
      },
    ],
  })
  await page.route('**/api/media?*', (route) => {
    const parsed = new URL(route.request().url())
    if (parsed.searchParams.has('image')) return route.continue()
    return fulfillRangeVideo(route, clip, 'video/mp4')
  })
  await page.reload()

  await button('我的收藏').click()
  await button('播放 ' + multiQualityFilm.title).click()
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2)

  const hud = page.locator('[data-volume-hud]')
  await expect(hud).toHaveCount(0)

  const slider = page.getByLabel('音量', { exact: true })
  await slider.fill('0.5')
  await slider.evaluate((el) => el.blur())
  await expect(hud).toHaveCount(0)

  await page.keyboard.press('ArrowUp')
  await expect(hud).toBeVisible()
  await expect(hud).toHaveAttribute('data-volume-hud', '55')
  await expect(hud).toContainText('55%')

  const box = await hud.boundingBox()
  const viewport = page.viewportSize()
  expect(box).not.toBeNull()
  expect(Math.abs(box.x + box.width / 2 - viewport.width / 2)).toBeLessThan(6)
  expect(box.y).toBeGreaterThanOrEqual(56)
  expect(box.y).toBeLessThanOrEqual(96)

  await page.keyboard.press('ArrowDown')
  await expect(hud).toHaveAttribute('data-volume-hud', '50')
  await expect(hud).toContainText('50%')

  await page.keyboard.press('m')
  await expect(hud).toHaveAttribute('data-volume-hud', '0')
  await expect(hud).toContainText('静音')

  await page.keyboard.press('m')
  await expect(hud).toHaveAttribute('data-volume-hud', '50')
  await expect(hud).toContainText('50%')

  await expect(hud).toHaveCount(0, { timeout: 2500 })
})
