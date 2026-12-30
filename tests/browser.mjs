import { chromium } from 'playwright'
import { defaultSources } from '../packages/core/src/sources.ts'
import { multiQualityFilm } from './fixtures/films.ts'
import { seedLibrary } from './fixtures/library.mjs'
import { AxeBuilder } from '@axe-core/playwright'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { performance } from 'node:perf_hooks'

const endpoint = process.env.KURITV_TEST_ENDPOINT
if (!endpoint) throw Error('Run cargo test server::tests::browser -- --ignored --nocapture')
mkdirSync('.work', { recursive: true })
const browser = await chromium.launch({ channel: 'chrome' })
const context = await browser.newContext({ viewport: { width: 1320, height: 860 } })
const page = await context.newPage()
const errors = []
page.on('pageerror', (e) => errors.push(e.message))
const btn = (name) => page.getByRole('button', { name, exact: true }).first()
const settled = (name) => page.locator(`section[aria-label="${name}"]:not([aria-busy="true"])`).waitFor()
const escapeRegex = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const romanceSources = defaultSources.filter(
  (item) => item.enabled && item.kind === 'cms' && item.categories?.言情总裁,
)
assert.ok(romanceSources.length >= 2)
const [firstRomanceSource, secondRomanceSource] = romanceSources
const firstCatalog = new URL(firstRomanceSource.url).hostname
const secondCatalog = new URL(secondRomanceSource.url).hostname
const firstRomanceCategory = firstRomanceSource.categories.言情总裁
const secondRomanceCategory = secondRomanceSource.categories.言情总裁
const watchedSourceNames = [
  ...new Set(
    [
      firstRomanceSource.name,
      secondRomanceSource.name,
      ...defaultSources.filter((s) => s.enabled && s.kind === 'cms').slice(0, 4).map((s) => s.name),
    ].map(escapeRegex),
  ),
].join('|')
const sourceLabels = new RegExp(
  `${watchedSourceNames}|\\d+\\s*个来源|\\d+\\s*个源无结果|片源管理|管理片源|片源连接失败|模拟后端超时详情`,
)
const click = async (name) => {
  if (name === '返回' || name === '下载当前视频') await page.mouse.move(740, 365)
  await btn(name).click()
}
const shot = async (file) => page.screenshot({ path: '.work/' + file + '.png' })
const checkCorners = async (selector) => {
  const radii = await page
    .locator(selector)
    .evaluateAll((els) => els.map((el) => getComputedStyle(el).borderRadius))
  assert.ok(radii.length > 0 && radii.every((radius) => !radius.includes(' ')), radii.join(', '))
}
const time = () => performance.now()
const log = (name, t) => console.log(name, Math.round(time() - t), 'ms')
const video = () =>
  page.locator('video').evaluate((v) => ({
    width: v.videoWidth,
    position: v.currentTime,
    duration: v.duration,
    paused: v.paused,
    speed: v.playbackRate,
  }))
await page.addInitScript((url) => {
  window.__TAURI_INTERNALS__ = {
    invoke: async (key) => {
      if (key === 'endpoint') return url
      throw new Error('Unexpected IPC ' + key)
    },
  }
}, endpoint)
page.setDefaultTimeout(18000)
try {
  const start = time()
  await page.goto('http://localhost:1420', { waitUntil: 'domcontentloaded' })
  await page.getByRole('navigation', { name: '影视分类' }).waitFor()
  log('Vite 导航就绪', start)
  await page.locator('.hero-actions:not([inert]), .hero .empty').first().waitFor({ timeout: 30000 })
  log((await page.locator('.hero-actions:not([inert])').isVisible()) ? '首页推荐就绪' : '首页推荐空态', start)
  await page
    .waitForFunction(
      () => {
        const covers = document.querySelectorAll('.thumbs img')
        return (
          document.querySelector('.hero .empty') ||
          (covers.length === 4 && [...covers].every((image) => image.complete))
        )
      },
      undefined,
      { timeout: 6500 },
    )
    .catch(async (e) => {
      if (e.name !== 'TimeoutError') throw e
      console.log('首页热榜部分返回，已显示', await page.locator('.thumbs button').count())
    })
  await page.waitForTimeout(550)
  const brand = btn('KuriTV 首页')
  await brand.locator('img').evaluateAll((images) => Promise.all(images.map((image) => image.decode())))
  await brand.screenshot({ path: '.work/brand.png' })
  await shot('home')
  await checkCorners('.search, .hero-actions button, .shelf-pager:not([hidden])')
  for (const width of [880, 1080, 1500, 390]) {
    await page.setViewportSize({ width, height: width === 880 ? 600 : width === 1500 ? 740 : 800 })
    if (width >= 880) {
      const mark = await brand.getByAltText('KuriTV').boundingBox()
      const nav = await page.getByRole('navigation', { name: '影视分类' }).boundingBox()
      assert.ok(mark && mark.width > 0 && mark.x + mark.width < nav.x)
      assert.ok(
        await page.locator('nav').evaluate((el) => {
          const buttons = [...el.querySelectorAll('button')]
          const drag = (x, y) => document.elementFromPoint(x, y)?.hasAttribute('data-tauri-drag-region')
          return buttons.every((button, index) => {
            const { left, right, width, height, top, bottom } = button.getBoundingClientRect()
            const x = left + width / 2
            return (
              top >= 21 &&
              height >= 24 &&
              height <= 30 &&
              drag(x, 12) &&
              drag(x, 20) &&
              drag(x, bottom + 4) &&
              document.elementFromPoint(x, top + height / 2) === button &&
              (!index ||
                drag((left + buttons[index - 1].getBoundingClientRect().right) / 2, top + height / 2))
            )
          })
        }),
      )
    }
    await shot('home' + width)
  }
  await page.setViewportSize({ width: 1320, height: 860 })
  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze()
  const positions = await page.locator('.top').evaluate(async (bar) => {
    const samples = new Set()
    const tabs = bar.querySelectorAll('nav button')
    const measure = () => {
      const y = ['.brand', 'nav', '.search'].map(
        (selector) => bar.querySelector(selector).getBoundingClientRect().y,
      )
      samples.add([getComputedStyle(bar).borderBottomWidth, ...y].join(','))
    }
    measure()
    for (const i of [1, 0, 2, 0]) {
      tabs[i].click()
      const start = performance.now()
      do {
        await new Promise(requestAnimationFrame)
        measure()
      } while (performance.now() - start < (i === 1 ? 260 : 50))
    }
    return [...samples]
  })
  assert.equal(positions.length, 1, '频道切换时顶栏发生位移 ' + positions.join(' → '))
  for (const [name, file] of [
    ['电影', 'movies'],
    ['电视剧', 'shows'],
  ]) {
    await click(name)
    await page.locator('.catalog-filters').waitFor()
    await settled(name)
    assert.equal(await btn('片源管理').count(), 0)
    await page.waitForTimeout(1800)
    await shot(file)
    await page.setViewportSize({ width: 880, height: 600 })
    await shot(file + '880')
    assert.ok(await page.locator('.catalog-filters').evaluate((el) => el.scrollWidth <= el.clientWidth))
    await page.setViewportSize({ width: 1320, height: 860 })
  }
  await click('精选')
  console.log('axe', JSON.stringify(scan.violations.map((v) => [v.id, v.nodes.length, v.nodes[0]?.target])))
  const searchField = page.getByRole('combobox', { name: '搜索影片' })
  const film = {
    ...multiQualityFilm,
    image: '',
    lines: [1080, 480].map((height) => ({
      name: height + 'p',
      episodes: [{
        name: '正片',
        url: 'https://video.blender.org/object-storage/web_videos/3d95fb3d-c866-42c8-9db1-fe82f48ccb95-' +
          (height === 1080 ? 804 : height) + '.mp4',
      }],
    })),
  }
  await seedLibrary(page, { history: [{ film, line: 0, ep: 0, time: 0, duration: 464 }] })
  await page.reload()
  await page.keyboard.press('Control+k')
  assert.equal(await searchField.evaluate((el) => el === document.activeElement), true)
  await searchField.fill('星')
  await page.getByRole('grid', { name: '搜索建议' }).waitFor()
  await page.keyboard.press('ArrowDown')
  assert.equal(await searchField.getAttribute('aria-activedescendant'), 'quick-0')
  await page.waitForTimeout(220)
  await shot('quick-search')
  await page.keyboard.press('Escape')
  assert.equal(await page.getByRole('grid', { name: '搜索建议' }).count(), 0)
  await click('清空搜索')
  await click('观看历史')
  const historyCard = page
    .locator('.overlay-page .card')
    .filter({ has: page.getByRole('button', { name: '播放 星轨', exact: true }) })
  await historyCard.hover()
  const detailButton = historyCard.getByRole('button', { name: '详情 星轨' })
  await detailButton.click()
  const details = page.getByRole('dialog', { name: '星轨' })
  const checkInitialFocus = async () => {
    assert.ok(await details.getByRole('heading').evaluate((el) => el === document.activeElement))
    assert.equal(
      await details
        .getByRole('button', { name: '关闭' })
        .evaluate((el) => getComputedStyle(el, '::after').visibility),
      'hidden',
    )
  }
  await checkInitialFocus()
  await page.keyboard.press('Escape')
  await details.waitFor({ state: 'hidden' })
  await detailButton.press('Enter')
  await checkInitialFocus()
  await page.keyboard.press('Tab')
  assert.ok(
    await details.getByRole('button', { name: '关闭' }).evaluate((el) => el.matches(':focus-visible')),
  )
  await page.keyboard.press('Escape')
  await details.waitFor({ state: 'hidden' })
  assert.ok(await detailButton.evaluate((el) => el === document.activeElement))
  await detailButton.click()
  await details.getByRole('button', { name: '收藏', exact: true }).click()
  assert.equal(await details.getByRole('button', { name: '已收藏' }).getAttribute('aria-pressed'), 'true')
  await click('关闭')
  assert.equal(await historyCard.getByRole('button', { name: '取消收藏' }).getAttribute('aria-pressed'), 'true')
  await click('我的收藏')
  assert.equal(await page.locator('.overlay-page .grid .card').count(), 1)
  const play = time()
  await click('播放 星轨')
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
  log('视频开始播放', play)
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.4)
  assert.ok((await video()).width > 0)
  await page.keyboard.press('Space')
  assert.equal((await video()).paused, true)
  const pausedAt = (await video()).position
  const track = await page.getByRole('slider', { name: '播放进度' }).boundingBox()
  await page.mouse.move(track.x + track.width * 0.3, track.y + track.height / 2)
  await page.mouse.down()
  await page.mouse.move(track.x + track.width * 0.6, track.y + track.height / 2)
  await page.locator('.scrubbing .seek-preview').waitFor()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  assert.equal((await video()).position, pausedAt)
  assert.equal((await video()).paused, true)
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press(']')
  assert.equal((await video()).speed, 1.25)
  await page.keyboard.press('a')
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('b')
  await page.locator('.loop-label').waitFor()
  await page.locator('.loop-label').click()
  await page.locator('input[type=file]').setInputFiles({
    name: 'test.srt',
    mimeType: 'text/plain',
    buffer: Buffer.from('1\n00:00:00,000 --> 00:00:55,000\nKuriTV 字幕'),
  })
  await page.waitForFunction(() => document.querySelector('video').textTracks[0]?.cues?.length === 1)
  assert.doesNotMatch(await page.locator('.player-top').innerText(), /NASA 影像库/)
  await click('清晰度')
  await page.locator('.player-panel').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
  assert.ok(
    await page.evaluate(() => {
      const panel = document.querySelector('.player-panel').getBoundingClientRect()
      const anchor = document.querySelector('.toolbar [aria-label=清晰度][aria-expanded=true]').getBoundingClientRect()
      const line = document.querySelector('.timeline').getBoundingClientRect()
      return (
        Math.abs(panel.left + panel.width / 2 - anchor.left - anchor.width / 2) < 2 &&
        panel.bottom <= line.top &&
        anchor.top - panel.bottom < 50
      )
    }),
  )
  await click('播放设置')
  assert.equal(await page.locator('.player-panel').count(), 1)
  const checkLoop = async () => {
    assert.ok(
      await page.locator('.loop-options').evaluate((row) => {
        const ideal = document.querySelector('.player-panel .formats button').offsetHeight
        const buttons = Array.from(row.querySelectorAll('button'))
        return (
          buttons.length === 3 &&
          buttons.every(
            (b) =>
              b.offsetTop === buttons[0].offsetTop &&
              b.offsetHeight === ideal &&
              b.scrollWidth <= b.clientWidth,
          )
        )
      }),
    )
  }
  await checkLoop()
  await click('单集循环')
  await checkLoop()
  await click('单集循环')
  await click('设 A 点')
  await checkLoop()
  await page.locator('.loop-heading button').click()
  await checkLoop()
  await shot('options')
  await page.keyboard.press('Escape')
  assert.equal(await btn('播放设置').evaluate((el) => el === document.activeElement), true)
  await click('清晰度')
  await click('480P 标清')
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return v.videoWidth > 0 && v.videoWidth < 1280 && v.currentTime >= 10
  })
  await page.waitForFunction(() => {
    const v = document.querySelector('video')
    return !v.seeking && v.readyState >= 2 && v.currentTime > 9
  })
  assert.equal((await video()).paused, true)
  assert.equal(await page.locator('.play-state').count(), 0)
  await page.waitForTimeout(300)
  assert.ok((await video()).position > 9)
  await page.getByText('KuriTV 字幕', { exact: true }).waitFor()
  await shot('player')
  await click('清晰度')
  await page.locator('.player-panel').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
  await shot('quality')
  await click('关闭面板')
  console.log('切换清晰度', await video())
  await btn('保存截图').hover()
  await page.waitForFunction(
    () =>
      getComputedStyle(document.querySelector('.player-top [aria-label="保存截图"]'), '::after').opacity === '1',
    null,
    { timeout: 500 },
  )
  await shot('tooltip-real')
  await click('倍速')
  assert.equal(await page.locator('.speed-menu button').count(), 9)
  await page
    .locator('.speed-menu,.caption-overlay')
    .evaluateAll((items) => Promise.all(items.flatMap((el) => el.getAnimations().map((a) => a.finished))))
  assert.ok(
    await page.evaluate(() => {
      const menu = document.querySelector('.speed-menu').getBoundingClientRect()
      return (
        menu.height <= 48 &&
        new Set([...document.querySelectorAll('.speed-menu button')].map((b) => b.offsetTop)).size === 1 &&
        menu.left >= 0 &&
        menu.right <= innerWidth &&
        menu.top >= document.querySelector('.caption-overlay').getBoundingClientRect().bottom &&
        menu.bottom <= document.querySelector('.timeline').getBoundingClientRect().top
      )
    }),
  )
  await shot('speed-menu')
  await click('1.75×')
  assert.equal((await video()).speed, 1.75)
  assert.equal((await video()).paused, true)
  await btn('倍速').focus()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Escape')
  assert.equal(await page.locator('.speed-menu').count(), 0)
  assert.equal(await page.locator('.player').count(), 1)
  await page.keyboard.press('Enter')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('ArrowLeft')
  await page.keyboard.press('Enter')
  assert.equal((await video()).speed, 1.25)
  await click('返回')
  await click('观看历史')
  await click('播放 星轨')
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 9)
  await click('返回')
  const begin = time()
  await page.getByLabel('搜索影片', { exact: true }).fill('西游记')
  await page.keyboard.press('Enter')
  const resultCards = page.locator('.overlay-page .grid .card')
  await resultCards.first().waitFor()
  log('搜索首批结果', begin)
  await page.waitForTimeout(3500)
  await shot('search')
  const count = await resultCards.count()
  console.log('聚合结果', count)
  const scroll = page.locator('.scroll').first()
  const scrollToEnd = async () => {
    assert.ok(
      await scroll.evaluate((el) => {
        el.scrollTop = el.scrollHeight
        return el.scrollHeight > el.clientHeight
      }),
      '列表需要有足够内容供滚动加载',
    )
  }
  await scroll.evaluate((el) => (el.scrollTop = 250))
  const top = await scroll.evaluate((el) => el.scrollTop)
  await click('设置')
  await click('返回搜索')
  assert.equal(await page.getByLabel('搜索影片').inputValue(), '西游记')
  assert.ok((await resultCards.count()) >= count)
  assert.equal(await scroll.evaluate((el) => el.scrollTop), top)
  const pick = resultCards.locator('.card-info.pick').first()
  await pick.click()
  await page.getByRole('dialog').waitFor()
  assert.ok((await page.locator('dialog .episodes button').count()) > 1)
  await page.waitForTimeout(300)
  await shot('episodes')
  await click('关闭')
  await click('短剧')
  await btn('反转爽剧').waitFor()
  assert.equal(await btn('题材').getAttribute('aria-pressed'), 'true')
  await click('反转爽剧')
  assert.equal(await btn('反转爽剧').getAttribute('aria-pressed'), 'true')
  await page.locator('.grid .card').first().waitFor()
  await page.waitForTimeout(2100)
  const dramas = await page.locator('.grid .card').count()
  assert.ok(dramas > 0 && (await page.locator('.grid .short-drama').count()) === dramas)
  console.log('国产反转爽剧', dramas)
  await shot('short-dramas')
  await page.locator('.grid .card-info').first().click()
  await page.locator('dialog .facts', { hasText: '反转爽剧' }).waitFor()
  assert.ok((await page.locator('dialog .film-overview .facts').innerText()).trim())
  await page.waitForTimeout(250)
  await shot('short-details')
  await click('关闭')
  await click('古装仙侠')
  await page.locator('.grid .short-drama .card-info').first().click()
  await page.locator('dialog .facts', { hasText: '古装仙侠' }).waitFor()
  await click('关闭')
  await click('题材')
  await click('分集')
  await page.locator('.grid .short-drama .card-info.pick').first().click()
  await page.locator('dialog .episodes button').first().waitFor()
  assert.ok((await page.locator('dialog .episodes button').count()) >= 30)
  await page.waitForTimeout(350)
  await checkCorners('dialog, .ranges button, .episodes button')
  await shot('short-episodes')
  await click('关闭')
  await click('直播')
  await page.locator('.grid .card').first().waitFor()
  assert.equal(await btn('全部').getAttribute('aria-pressed'), 'true')
  await settled('直播')
  assert.equal(await btn('片源管理').count(), 0)
  await page.waitForTimeout(900)
  await checkCorners('.channel-tools button, .filter-field')
  const filterBox = await page.locator('.filter-field').boundingBox()
  const allBox = await btn('全部').boundingBox()
  assert.ok(Math.abs(filterBox.y - allBox.y) <= 1 && filterBox.height === allBox.height)
  await shot('live')
  console.log('已渲染直播卡片', await page.locator('.grid .card').count())
  await page.getByLabel('筛选频道').fill('CCTV')
  assert.ok((await page.locator('.grid .card').count()) > 0)
  await click('设置')
  await click('管理片源')
  const firstCms = defaultSources.find((item) => item.kind === 'cms' && item.enabled)
  assert.ok(firstCms)
  const source = page.getByRole('switch', { name: firstCms.name })
  await source.waitFor()
  await shot('sources')
  await source.click()
  assert.equal(await source.getAttribute('aria-checked'), 'false')
  await source.click()
  assert.equal(await source.getAttribute('aria-checked'), 'true')
  await click('添加片源')
  assert.equal(await page.locator('select').count(), 0)
  assert.equal(await page.getByLabel('片源地址').evaluate((input) => document.activeElement === input), true)
  await page.getByLabel('片源地址').fill('invalid')
  await click('验证并添加')
  await page.getByRole('alert').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await click('KuriTV 首页')
  await click('打开视频')
  assert.equal(await btn('片源管理').count(), 0)
  await click('打开链接')
  assert.ok(await page.getByLabel('视频链接').evaluate((el) => el === document.activeElement))
  await page
    .getByLabel('视频链接')
    .fill('https://video.blender.org/object-storage/web_videos/7b2eff2a-35f2-4403-9d88-d0dd6e4b5ba1-480.mp4')
  await click('播放')
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
  const dl = time()
  await click('下载当前视频')
  await click('返回')
  await click('下载管理')
  await btn('离线播放').waitFor({ timeout: 90000 })
  log('下载完毕', dl)
  const [job] = await (await fetch(endpoint + '/downloads')).json()
  assert.equal(job.done, 3945459)
  console.log('端到端下载 MiB/s', ((job.done * 1000) / (time() - dl) / 1048576).toFixed(2))
  await shot('downloads')
  await click('离线播放')
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0)
  console.log('离线回放', await video())
  for (const rate of [2.5, 3, 1.5]) {
    const before = (await video()).position
    await click('倍速')
    await click(rate + '×')
    await page.waitForFunction(
      ({ rate, before }) => {
        const v = document.querySelector('video')
        return v.playbackRate === rate && v.currentTime > before + 1 && !v.paused && v.videoWidth > 0
      },
      { rate, before },
    )
  }
  console.log('离线 2.5×、3× 与回切 1.5× 通过')
  await click('返回')
  await click('打开视频')
  await click('打开链接')
  await page
    .getByLabel('视频链接')
    .fill(
      'https://video.blender.org/object-storage/streaming_playlists/hls/04da454b-9893-4184-98f3-248d00625efe/0fe74282-868e-4952-af13-944d9ae6c17b-master.m3u8',
    )
  await click('播放')
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.15, null, {
    timeout: 35000,
  })
  console.log('HLS 实播', await video())
  await page.getByLabel('音量', { exact: true }).fill('0.34')
  const volume = () => page.locator('video').evaluate((v) => Math.round(v.volume * 100))
  assert.equal(await volume(), 34)
  await click('静音')
  assert.equal(await volume(), 0)
  await page.reload()
  await searchField.fill('星轨')
  await page
    .getByRole('grid', { name: '搜索建议' })
    .getByRole('button', { name: /播放 星轨/ })
    .waitFor()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await btn('取消静音').waitFor()
  assert.equal(await volume(), 0)
  await click('取消静音')
  assert.equal(await volume(), 34)
  await page.keyboard.press('ArrowUp')
  assert.equal(await volume(), 39)
  await click('返回')
  const resumeShelf = page.locator('.shelf').filter({ has: page.getByRole('heading', { name: '继续观看' }) })
  await resumeShelf.getByRole('button', { name: '播放 星轨', exact: true }).click()
  assert.equal(await volume(), 39)
  console.log('快速播放、音量、静音、跨刷新恢复通过')
  await click('返回')
  const requests = new Map()
  const slowSource = Promise.withResolvers()
  const slowPage = Promise.withResolvers()
  await page.route(endpoint + '/search', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const { url, kind, query, page } = route.request().postDataJSON()
    if (query !== '弱网测试') return route.continue()
    const host = new URL(url).hostname
    if (kind !== 'cms' || ![firstCatalog, secondCatalog].includes(host)) return route.fulfill({ json: [] })
    const key = host + '/' + page
    requests.set(key, (requests.get(key) || 0) + 1)
    if (page > 3) return route.fulfill({ json: [] })
    if (host === firstCatalog && page === 1) await slowSource.promise
    if (host === firstCatalog && page === 3) {
      await slowPage.promise
      return route.fulfill({
        json: Array.from({ length: 60 }, (_, index) => ({
          key: 'late' + index,
          title: query + '追加' + index,
          year: '2025',
          lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://video.example.org/movie.mp4' }] }],
        })),
      })
    }
    if (page === 2 && requests.get(key) === 1) return route.fulfill({ status: 504, body: '模拟后端超时详情' })
    const episodes = Array.from({ length: host === firstCatalog ? 105 : 100 }, (_, i) => ({
      name: '第' + String(i + 1).padStart(2, '0') + '集',
      url: 'https://video.example.org/' + i + '.mp4',
    }))
    return route.fulfill({
      json: [
        {
          key: 'k' + page,
          title: query + page,
          year: '2025',
          genre: '剧情',
          lines: [{ name: '高清', episodes }],
        },
        ...Array.from({ length: page < 3 ? 23 : 0 }, (_, i) => ({
          key: page + '-' + i,
          title: query + page + '配片' + i,
          year: '2025',
          lines: [{ name: '高清', episodes: episodes.slice(0, 1) }],
        })),
      ],
    })
  })
  await page.getByLabel('搜索影片').fill('弱网测试')
  await page.keyboard.press('Enter')
  const results = page.locator('section[aria-label="搜索"]')
  const ranges = page.getByRole('group', { name: '集数范围' })
  await click('选集 弱网测试1')
  await ranges.getByRole('button', { name: '51 – 100' }).click()
  await btn('第51集').focus()
  assert.equal(await ranges.getByRole('button', { name: '101 – 105' }).count(), 0)
  slowSource.resolve()
  await ranges.getByRole('button', { name: '101 – 105' }).waitFor()
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert.equal(await btn('第51集').evaluate((button) => button === document.activeElement), true)
  assert.equal(await ranges.getByRole('button', { name: '51 – 100' }).getAttribute('aria-pressed'), 'true')
  assert.doesNotMatch(await page.getByRole('dialog').innerText(), sourceLabels)
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await settled('搜索')
  assert.equal(await resultCards.count(), 24)
  assert.doesNotMatch(await results.innerText(), sourceLabels)
  assert.equal(await results.getByRole('button', { name: /加载更多|显示更多/ }).count(), 0)
  assert.equal(requests.size, 2)
  await scrollToEnd()
  await btn('重试').waitFor()
  await settled('搜索')
  assert.equal(await resultCards.count(), 24)
  assert.doesNotMatch(await results.innerText(), sourceLabels)
  await click('重试')
  await btn('选集 弱网测试2').waitFor()
  await settled('搜索')
  assert.equal(await btn('重试').count(), 0)
  assert.equal(await resultCards.count(), 48)
  for (const host of [firstCatalog, secondCatalog]) {
    assert.equal(requests.get(host + '/1'), 1)
    assert.equal(requests.get(host + '/2'), 2)
  }
  await click('选集 弱网测试1')
  await page.locator('dialog').evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
  const before = await ranges.boundingBox()
  await ranges.getByRole('button', { name: '101 – 105' }).click()
  assert.equal(await page.locator('dialog .episodes button').count(), 5)
  assert.equal((await ranges.boundingBox()).y, before.y)
  await btn('第105集').waitFor()
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await scrollToEnd()
  await click('选集 弱网测试3')
  await btn('第02集').focus()
  slowPage.resolve()
  await results.locator('.card-name', { hasText: '弱网测试追加0' }).waitFor()
  assert.equal(await page.getByRole('dialog').count(), 1)
  assert.equal(await btn('第02集').evaluate((button) => button === document.activeElement), true)
  await page.keyboard.press('Escape')
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  await scrollToEnd()
  await btn('播放 弱网测试追加59').waitFor()
  assert.equal(await resultCards.count(), 109)
  for (const host of [firstCatalog, secondCatalog]) assert.equal(requests.get(host + '/3'), 1)
  await click('设置')
  await click('管理片源')
  await source.click()
  await source.click()
  await click('返回设置')
  await click('返回搜索')
  await settled('搜索')
  assert.equal(await btn('选集 弱网测试1').count(), 1)
  assert.equal(await btn('播放 弱网测试追加59').count(), 0)
  assert.doesNotMatch(await results.innerText(), sourceLabels)
  await context.setOffline(true)
  await click('查看离线视频')
  await btn('离线播放').waitFor()
  await context.setOffline(false)
  await btn('查看离线视频').waitFor({ state: 'hidden' })
  const channelRequests = []
  const customUrl = 'https://video.example.org/api/'
  const customQueries = []
  await page.route(endpoint + '/search', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const { query, url, kind, category } = route.request().postDataJSON()
    if (url === customUrl) customQueries.push(query)
    if (query) return route.fulfill({ json: [] })
    channelRequests.push(url)
    const host = new URL(url).hostname
    const collection = host === firstCatalog && category === firstRomanceCategory
    if (collection || (host === secondCatalog && category === secondRomanceCategory)) {
      const drama = {
        key: 'drama',
        title: '一场意外的重逢',
        area: '中国大陆',
        cast: '张三 李四',
        year: '2025',
        genre: '言情总裁',
        tags: '甜宠,职场,言情总裁',
        note: collection ? '全集完结' : '已完结',
        lines: [
          {
            name: '高清',
            episodes: collection
              ? [{ name: '全集', url: 'https://video.example.org/all.mp4' }]
              : Array.from({ length: 80 }, (_, i) => ({
                  name: '第' + String(i + 1).padStart(2, '0') + '集',
                  url: 'https://video.example.org/' + i + '.mp4',
                })),
          },
        ],
      }
      return route.fulfill({
        json: [
          drama,
          { ...drama, title: '海外剧', key: 'foreign', area: '美国' },
          { ...drama, title: '同名漫剧', key: 'animation' },
        ],
      })
    }
    if (kind === 'm3u') {
      const station = (title, genre) => ({
        key: title,
        title,
        genre,
        lines: [
          {
            name: '直播',
            episodes: [
              { name: '正片', url: 'https://video.example.org/' + encodeURIComponent(title) + '.m3u8' },
            ],
          },
        ],
      })
      return route.fulfill({
        json: [
          station('湖南卫视', '卫视'),
          station('长沙新闻', '地方台'),
          ...Array.from({ length: 76 }, (_, i) => station('CCTV 测试' + i, '央视')),
        ],
      })
    }
    return route.fulfill({
      json: Array.from({ length: 105 }, (_, i) => ({
        key: String(i),
        title: '科幻片' + i,
        year: i % 3 ? '2025' : '2024',
        area: i % 2 ? '美国' : '中国大陆',
        hits: 200 - i,
        rating: i === 3 ? 8.9 : undefined,
        updated: i === 6 ? '2026-12-01' : '2025-01-01',
        lines: [{ name: '高清', episodes: [{ name: '正片', url: 'https://video.example.org/1.mp4' }] }],
      })),
    })
  })
  const runSearch = async () => {
    await page.getByLabel('搜索影片').fill('返回测试')
    await page.keyboard.press('Enter')
    await btn('返回频道').waitFor()
  }
  await click('短剧')
  await click('言情总裁')
  await btn('选集 一场意外的重逢').waitFor()
  await settled('短剧')
  assert.equal(await page.locator('.grid .card').count(), 1)
  assert.equal(await page.locator('.grid .sub').textContent(), '甜宠 · 职场')
  assert.equal(await page.locator('.grid .badge').textContent(), '80 集')
  await click('选集 一场意外的重逢')
  const formatOptions = page.getByRole('group', { name: '播放方式' })
  const collectionOption = formatOptions.getByRole('button', { name: '合集', exact: true })
  const episodeOption = formatOptions.getByRole('button', { name: '分集', exact: true })
  assert.doesNotMatch(await page.getByRole('dialog').innerText(), sourceLabels)
  assert.equal(await episodeOption.getAttribute('aria-pressed'), 'true')
  assert.equal(await collectionOption.getAttribute('aria-pressed'), 'false')
  await click('51 – 80')
  await btn('第80集').waitFor()
  assert.equal(await page.locator('dialog .episodes button').count(), 30)
  await collectionOption.click()
  assert.equal(await page.locator('dialog .episodes').count(), 0)
  await episodeOption.click()
  await btn('第01集').waitFor()
  await click('关闭')
  await click('合集')
  assert.equal(await page.locator('.grid .badge').textContent(), '全剧合集')
  await page.locator('.grid .card').first().hover()
  await click('详情 一场意外的重逢')
  assert.equal(await page.locator('dialog .episodes').count(), 0)
  await click('关闭')
  await click('分集')
  assert.equal(await page.locator('.grid .badge').textContent(), '80 集')
  await click('电影')
  await click('科幻')
  await page.locator('.catalog-filters').getByText('内地', { exact: true }).click()
  await click('2024')
  await settled('电影')
  assert.equal(await page.locator('.grid .card').count(), 18)
  const topFilm = page.locator('.grid .card-name').first()
  assert.equal(await topFilm.textContent(), '科幻片0')
  await click('最新')
  assert.equal(await topFilm.textContent(), '科幻片6')
  await click('地区')
  await click('高分好评')
  assert.equal(await topFilm.textContent(), '科幻片3')
  await click('重置')
  assert.equal(await btn('类型').getAttribute('aria-pressed'), 'true')
  await click('科幻')
  await settled('电影')
  assert.equal(await btn('播放 科幻片104').count(), 0)
  await scrollToEnd()
  await btn('播放 科幻片104').waitFor()
  await scroll.evaluate((el) => (el.scrollTop = 620))
  await runSearch()
  await runSearch()
  await click('返回频道')
  assert.equal(await btn('科幻').getAttribute('aria-pressed'), 'true')
  assert.equal(await scroll.evaluate((el) => el.scrollTop), 620)
  assert.equal(await btn('播放 科幻片104').count(), 1)
  await click('直播')
  await page.locator('.grid .card').first().waitFor()
  await settled('直播')
  await click('卫视')
  await btn('播放 湖南卫视').waitFor()
  assert.equal(await btn('播放 长沙新闻').count(), 0)
  await click('地方台')
  await btn('播放 长沙新闻').waitFor()
  assert.equal(await btn('播放 湖南卫视').count(), 0)
  await click('央视')
  await btn('播放 CCTV 测试1').waitFor()
  assert.equal(await btn('播放 长沙新闻').count(), 0)
  await page.getByLabel('筛选频道').fill('CCTV 测试')
  await btn('播放 CCTV 测试1').waitFor()
  await scroll.evaluate((el) => (el.scrollTop = 510))
  const channelCount = channelRequests.length
  await click('设置')
  await runSearch()
  await page.keyboard.press('Escape')
  assert.equal(await btn('央视').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByLabel('筛选频道').inputValue(), 'CCTV 测试')
  assert.equal(await scroll.evaluate((el) => el.scrollTop), 510)
  assert.equal(channelRequests.length, channelCount)
  await runSearch()
  await click('设置')
  await click('管理片源')
  await click('添加片源')
  await page.getByLabel('片源地址').fill(customUrl)
  await click('验证并添加')
  await page.getByRole('switch', { name: 'video.example.org' }).waitFor()
  const catalogs = page
    .locator('.source-list .source-row')
    .filter({ hasText: /点播\s*·/ })
    .filter({ hasNotText: 'video.example.org' })
    .getByRole('switch')
  assert.ok((await catalogs.count()) > 2)
  for (const toggle of await catalogs.all()) {
    if ((await toggle.getAttribute('aria-checked')) === 'true') await toggle.click()
    assert.equal(await toggle.getAttribute('aria-checked'), 'false')
  }
  await click('返回设置')
  await click('返回搜索')
  await click('清空搜索')
  assert.equal(await btn('央视').getAttribute('aria-pressed'), 'true')
  assert.equal(await page.getByLabel('筛选频道').inputValue(), 'CCTV 测试')
  assert.equal(await scroll.evaluate((el) => el.scrollTop), 510)
  await click('电视剧')
  await btn('搜索影片').waitFor()
  assert.equal(await btn('片源管理').count(), 0)
  assert.deepEqual(channelRequests.slice(channelCount), [customUrl])
  assert.deepEqual(customQueries, [''])
  await click('搜索影片')
  assert.equal(await page.getByLabel('搜索影片').evaluate((input) => input === document.activeElement), true)
  const recents = () => page.getByRole('grid', { name: '搜索历史' }).locator('.recent-term').allTextContents()
  assert.deepEqual(await recents(), ['返回测试', '弱网测试', '西游记'])
  await searchField.press('ArrowDown')
  await searchField.press('ArrowDown')
  await searchField.press('Enter')
  await page.getByRole('heading', { name: '“弱网测试”' }).waitFor()
  await page.reload()
  await searchField.focus()
  assert.deepEqual(await recents(), ['弱网测试', '返回测试', '西游记'])
  await click('删除搜索记录 返回测试')
  await searchField.press('ArrowDown')
  await click('清空搜索历史')
  assert.ok(await btn('取消').evaluate((b) => b === document.activeElement))
  await page.keyboard.press('Enter')
  assert.deepEqual(await recents(), ['弱网测试', '西游记'])
  await click('设置')
  const saveSearch = page.getByRole('switch', { name: '记录搜索历史' })
  await saveSearch.click()
  await searchField.focus()
  assert.deepEqual(await recents(), [])
  await runSearch()
  await click('设置')
  await saveSearch.click()
  await searchField.focus()
  assert.deepEqual(await recents(), ['弱网测试', '西游记'])
  await click('清空搜索历史')
  await click('确认清空')
  await page.reload()
  await searchField.focus()
  assert.deepEqual(await recents(), [])
  console.log('搜索历史排序、去重、重搜、关闭记录与清空通过')
  const link = 'https://example.org/movie.mp4?code=' + 'a'.repeat(120)
  await searchField.fill(link)
  await searchField.press('Enter')
  await page.getByRole('dialog', { name: '打开链接' }).waitFor()
  assert.ok(await page.getByLabel('视频链接').evaluate((el) => el === document.activeElement))
  assert.equal(await page.getByLabel('视频链接').inputValue(), link)
  await page.keyboard.press('Escape')
  await searchField.focus()
  assert.deepEqual(await recents(), [])
  assert.ok(!customQueries.some((query) => query.includes('example.org/movie')))
  console.log('搜索返回、分类与直播状态、仅搜索片源入口通过')
  console.log('聚合搜索、滚动分页重试、105 集选集和断网入口通过')
  assert.deepEqual(errors, [])
  console.log('浏览器交互通过')
} catch (e) {
  console.error(errors, await page.locator('.play-state,.warnings,.error,.toast').allTextContents())
  await shot('failure')
  throw e
} finally {
  await browser.close()
}
