import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { chromium, devices } = require(process.env.MYMUSIC_PLAYWRIGHT || 'playwright')
const origin = process.env.MYMUSIC_ORIGIN
const username = "admin"
const screenshots = process.env.MYMUSIC_SCREENSHOTS
const trackName = '海岸线'
const songActions = ['编辑歌曲信息', '添加至歌单', '查看歌手', '查看专辑', '下载到本地']
const deviceSongActions = [...songActions.slice(0, -1), '下载至本设备']
const browserSongDownload = menu => menu.getByRole('menuitem', { name: '下载到本地', exact: true })

async function checkPlayingBars(row, animated) {
  const bars = row.locator('.playing-bars:visible')
  await bars.first().waitFor({ timeout: 4000 })
  assert.equal(await bars.count(), 1)
  const metrics = await bars.evaluate(element => [...element.children].map(bar => {
    const { width, height, bottom } = bar.getBoundingClientRect()
    return { width, height: Math.round(height), bottom, animation: getComputedStyle(bar).animationName }
  }))
  assert.equal(metrics.length, 3)
  assert.ok(metrics.every(bar => bar.width === 2 && Math.abs(bar.bottom - metrics[0].bottom) < 0.1))
  if (animated) {
    assert.equal(new Set(metrics.map(bar => bar.animation)).size, 3)
    assert.ok(metrics.every(bar => bar.animation !== 'none'))
  } else {
    assert.deepEqual(metrics.map(bar => bar.height), [6, 11, 8])
    assert.ok(metrics.every(bar => bar.animation === 'none'))
  }
}

async function assertColumnOrder(row, selectors) {
  const boxes = await Promise.all(selectors.map(selector => row.locator(selector).boundingBox()))
  for (const [index, box] of boxes.entries()) {
    assert.ok(box && box.width > 0 && box.height > 0, `Column ${selectors[index]} is not visible`)
    if (index > 0) {
      assert.ok(box.x + 1 >= boxes[index - 1].x + boxes[index - 1].width, `Column ${selectors[index]} overlaps its neighbor`)
      assert.ok(Math.abs(box.y + box.height / 2 - (boxes[0].y + boxes[0].height / 2)) <= 2, 'Columns are not on the same center line')
    }
  }
}

async function assertFullHeightArtwork(mini) {
  const [bar, cover, text, controls] = await Promise.all([
    mini.evaluate(el => {
      const rect = el.getBoundingClientRect()
      return { x: rect.x + el.clientLeft, y: rect.y + el.clientTop, height: el.clientHeight }
    }), mini.locator('.player-cover-anchor').boundingBox(),
    mini.locator('.playing-summary').boundingBox(), mini.locator('.bar-compact').boundingBox(),
  ])
  assert.ok(Math.abs(cover.x - bar.x) <= 1 && Math.abs(cover.y - bar.y) <= 1)
  assert.ok(Math.abs(cover.height - bar.height) <= 1 && Math.abs(cover.width - cover.height) <= 1)
  assert.ok(cover.x + cover.width < text.x && text.width > 0 && text.x + text.width <= controls.x + 1)
}

async function assertNumberSpacing(row) {
  const metrics = await row.evaluate(item => {
    const digits = item.querySelector('.collection-track-number > span')
    const title = item.querySelector('.collection-track-title').getBoundingClientRect()
    return { gap: title.left - digits.getBoundingClientRect().right, titleWidth: title.width,
      clipped: digits.scrollWidth > digits.clientWidth, overflow: item.scrollWidth > item.clientWidth }
  })
  assert.ok(metrics.gap >= 8 && !metrics.clipped && !metrics.overflow && metrics.titleWidth > 0, JSON.stringify(metrics))
}

async function menuItemTexts(menu) {
  await menu.waitFor()
  return menu.getByRole('menuitem').evaluateAll(items => items.map(item => item.getAttribute('aria-label') ?? item.textContent.trim()))
}

async function assertDeviceDownloadUnavailable(menu, reason) {
  const download = menu.getByRole('menuitem', { name: '下载至本设备', exact: true })
  assert.equal(await download.isDisabled(), true)
  const description = await download.getAttribute('aria-describedby')
  assert.ok(description)
  assert.equal(await menu.locator(`[id="${description}"]`).innerText(), reason)
}

async function assertFilledSquareCover(image) {
  const result = await image.evaluate(async img => {
    await img.decode()
    const frame = img.closest('.collection-hero-cover').getBoundingClientRect()
    const art = img.getBoundingClientRect()
    return { width: frame.width, height: frame.height, imageRatio: img.naturalWidth / img.naturalHeight,
      objectFit: getComputedStyle(img).objectFit,
      edges: [art.left - frame.left, art.top - frame.top, art.right - frame.right, art.bottom - frame.bottom] }
  })
  assert.ok(result.width > 0 && Math.abs(result.width - result.height) <= 1, `Cover frame is not square: ${JSON.stringify(result)}`)
  assert.ok(result.edges.every(offset => Math.abs(offset) <= 1), `Artwork does not fill the frame: ${JSON.stringify(result)}`)
  assert.ok(result.imageRatio > 1)
  assert.equal(result.objectFit, 'cover')
}

async function assertCenteredSafeDialog(dialog, { compact = false, insetFixture = true } = {}) {
  const box = await dialog.evaluate(async node => {
    await Promise.allSettled(node.getAnimations().map(animation => animation.finished))
    const { x, y, width, height } = node.getBoundingClientRect()
    const styles = getComputedStyle(document.documentElement)
    return { x, y, width, height, vw: innerWidth, vh: innerHeight,
      top: parseFloat(styles.getPropertyValue('--safe-top')), bottom: parseFloat(styles.getPropertyValue('--safe-bottom')) }
  })
  const geometry = JSON.stringify(box)
  if (insetFixture) {
    assert.equal(box.vh, 500)
    assert.deepEqual([box.top, box.bottom], [25, 35])
  }
  assert.ok(box.width > 0 && box.width <= box.vw - 20 && (!compact || box.width <= 360), geometry)
  assert.ok(Math.abs(box.x + box.width / 2 - box.vw / 2) <= 2, `Dialog is not horizontally centered: ${geometry}`)
  assert.ok(box.y >= box.top - 1 && box.y + box.height <= box.vh - box.bottom + 1, `Dialog crosses a safe inset: ${geometry}`)
  assert.ok(Math.abs(box.y + box.height / 2 - (box.top + box.vh - box.bottom) / 2) <= 3, `Dialog is not vertically centered in the safe area: ${geometry}`)
}

async function login(page, account = username) {
  await page.goto(origin)
  await page.getByLabel('用户名', { exact: true }).fill(account)
  await page.getByRole('button', { name: '登录', exact: true }).click()
  await page.getByRole('button', { name: '随机播放全部', exact: true }).waitFor()
}

const trackButton = (page) => page.getByRole('button', { name: `播放 ${trackName}`, exact: true })
const trackRow = (page) => page.getByRole('region', { name: '最近添加' }).getByRole('listitem').filter({ has: trackButton(page) })

const lyricPreview = player => player.getByRole('button', { name: '查看完整歌词', exact: true })

async function checkQueueHeader(page, queue, windows = false) {
  const close = queue.getByRole('button', { name: '关闭队列', exact: true })
  await close.click({ trial: true })
  const header = queue.locator('.queue-header')
  const controls = await header.locator('h2, button').evaluateAll(elements => elements.map(el => {
    const rect = el.getBoundingClientRect()
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
      reached: el.contains(hit) || (el.disabled && el.parentElement.contains(hit)) }
  }))
  const viewport = page.viewportSize()
  const margin = windows ? (await page.locator('.app-header').boundingBox()).height : 0
  for (const item of controls) {
    assert.ok(item.reached && item.left >= 0 && item.right <= viewport.width + 1)
    assert.ok(item.top >= margin - 1 && item.bottom <= viewport.height)
  }
}

const searchScope = (page, name) => page.getByRole('tab', { name: new RegExp('^' + name + '( |$)') })
const searchKind = (page, name) => page.getByRole('group', { name: '搜索类别' }).getByRole('button', { name, exact: true })

async function selectSearchScope(page, name) {
  if (await page.locator('.search-results-dual').isVisible()) {
    await page.getByRole('region', { name, exact: true }).waitFor()
    return
  }
  await searchScope(page, name).click()
  await page.getByRole('tab', { name: new RegExp('^' + name + '( |$)'), selected: true }).waitFor()
}

const searchDownloadButton = row => row.getByRole('button', { name: '下载歌曲', exact: true })
const downloadChoice = (dialog, label) => dialog.locator(`[aria-label="${label}"]`)

async function openSearchDownloads(page, row) {
  await searchDownloadButton(row).click()
  const dialog = page.getByRole('dialog', { name: '下载歌曲', exact: true })
  await dialog.waitFor()
  await assertCenteredSafeDialog(dialog, { insetFixture: false })
  const options = dialog.locator('.search-download-options > *')
  assert.deepEqual(await options.allInnerTexts(), ['下载至本地', '下载至 NAS'])
  assert.ok(await options.evaluateAll(items => items.every(item => item.getBoundingClientRect().height >= 48)))
  return dialog
}

async function assertDownloadSpinner(button, animated = true) {
  const icon = button.locator('svg')
  assert.equal(await icon.count(), 1)
  assert.ok(await icon.evaluate(el => el.matches('.lucide-loader-circle.spin')))
  assert.equal(await icon.evaluate(el => getComputedStyle(el).animationName), animated ? 'spin' : 'none')
}

async function waitSearchDownloadStatus(row, status) {
  const button = searchDownloadButton(row).and(row.locator(`[title="${status}"]`))
  await button.waitFor()
  if (status === '已在本设备') {
    assert.equal(await button.locator('svg.lucide-check').count(), 1)
    assert.equal(await button.locator('.spin').count(), 0)
  } else {
    assert.equal(await button.getAttribute('aria-busy'), 'true')
    await assertDownloadSpinner(button)
  }
}

async function checkSearchField(page) {
  const field = page.locator('.unified-search .search-field')
  const button = field.getByRole('button', { name: '搜索', exact: true })
  const [bounds, input, submit] = await Promise.all([
    field.boundingBox(), field.getByRole('searchbox').boundingBox(), button.boundingBox(),
  ])
  assert.ok(bounds.width >= 80 && bounds.height >= 44)
  assert.equal(submit.width, 44)
  assert.ok(submit.height >= 44)
  assert.ok(input.x + input.width <= submit.x)
  assert.ok(Math.abs(bounds.y + bounds.height / 2 - submit.y - submit.height / 2) <= 1)
  assert.ok(bounds.x + bounds.width - submit.x - submit.width <= 2)
  assert.equal(await button.locator('svg').isVisible(), true)
  assert.equal(await button.evaluate(element => getComputedStyle(element).backgroundColor), 'rgba(0, 0, 0, 0)')
  return bounds
}

async function checkSearchToolbar(page) {
  const input = await checkSearchField(page)
  const [category, scope, provider] = await Promise.all([
    searchKind(page, '歌曲').boundingBox(),
    searchScope(page, '网络资源').boundingBox(),
    page.locator('summary[aria-label="音乐源"]').boundingBox(),
  ])
  assert.ok(input.y < category.y && category.y < scope.y)
  assert.ok([category, scope, provider].every(box => box.height >= 44))
  if (await page.locator('.android-layout').isVisible()) {
    const nas = await searchScope(page, 'NAS 资源').boundingBox()
    const width = page.viewportSize().width
    assert.ok(Math.abs(nas.x) <= 1 && Math.abs(scope.x + scope.width - width) <= 1)
    assert.ok(Math.abs(nas.width - scope.width) <= 1 && Math.abs(nas.x + nas.width - scope.x) <= 1)
    assert.ok(scope.y + scope.height <= provider.y + 1)
  } else {
    assert.ok(scope.x + scope.width <= provider.x)
    assert.ok(Math.abs(scope.y + scope.height / 2 - provider.y - provider.height / 2) <= 2)
  }
  return input.width
}

test('playlist uses the fixed collection layout and preserves independent memberships', { timeout: 65_000 }, async () => {
  await mkdir(screenshots, { recursive: true })
  const browser = await chromium.launch()
  try {
    const account = '歌单验证用户'
    const playlistName = '深夜电台 · 歌单演示'
    const renamed = '深夜电台 · 夜航歌单'
    const headers = { Origin: origin }
    const admin = await browser.newContext()
    await login(await admin.newPage())
    assert.equal((await admin.request.post(`${origin}/api/v1/users`, { headers, data: { username: account } })).status(), 201)
    await admin.close()

    const desktop = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark' })
    const page = await desktop.newPage()
    await login(page, account)
    const { tracks } = await (await desktop.request.get(`${origin}/api/v1/library?sort=added&descending=true`)).json()
    assert.equal(tracks.length, 3)
    const [newest, middle, oldest] = tracks
    const createPlaylist = async (name, trackId) => {
      const response = await desktop.request.post(`${origin}/api/v1/playlists`, { headers, data: { name, trackId } })
      assert.equal(response.status(), 201)
      return response.json()
    }
    const playlist = await createPlaylist(playlistName, oldest.id)
    const other = await createPlaylist('独立收藏备份', newest.id)
    const detailApi = `${origin}/api/v1/playlists/${playlist.id}`
    for (const track of [middle, newest]) {
      assert.ok((await desktop.request.put(`${detailApi}/tracks/${track.id}`, { headers })).ok())
    }
    const dates = new Map([[newest.id, '2025-01-03T00:00:00Z'], [middle.id, '2025-01-02T00:00:00Z'], [oldest.id, '2025-01-01T00:00:00Z']])
    let hideUnavailable = false
    const mockDetails = async route => {
      if (route.request().method() !== 'GET') return route.continue()
      const response = await route.fetch()
      if (!response.ok()) return route.fulfill({ response })
      const value = await response.json()
      const detailTracks = value.tracks.filter(track => !hideUnavailable || track.id !== oldest.id)
      await route.fulfill({ response, json: { ...value, tracks: detailTracks, trackAddedAt: Object.fromEntries(dates) } })
    }
    await page.route(detailApi, mockDetails)
    const detailUrl = `${origin}/#/playlists/${playlist.id}`
    const titleOrder = detail => detail.locator('.collection-track .collection-track-title').allTextContents()
    const membershipOrder = tracks.map(track => track.title)
    const expectActions = async (page, names) => {
      const menu = page.getByRole('menu')
      assert.deepEqual(await menuItemTexts(menu), names)
      return menu
    }
    const openActions = (detail, track) => detail.getByRole('button', { name: `${track.title} 更多操作`, exact: true }).click()
    await page.goto(detailUrl)
    const detail = page.locator('.collection-owned')
    const cover = detail.locator('.collection-hero-cover img')
    await cover.waitFor()
    const autoArt = await cover.getAttribute('src')
    const sourceImage = await desktop.request.get(new URL(oldest.artUrl, origin).href)
    const playlistImage = await desktop.request.get(new URL(autoArt, origin).href)
    assert.ok(playlistImage.ok() && sourceImage.ok())
    assert.deepEqual(await playlistImage.body(), await sourceImage.body())
    await detail.getByRole('heading', { name: playlistName }).waitFor()
    await detail.locator('.collection-track').last().waitFor()
    assert.deepEqual(await titleOrder(detail), membershipOrder)
    assert.match(await detail.locator('.collection-track-header').innerText(), /歌曲.*歌手.*专辑.*时长.*大小/s)
    assert.equal(await detail.locator('select, [draggable="true"]').count(), 0)
    assert.equal(await detail.getByRole('button', { name: /歌单排序|批量选择|切换为平铺/ }).count(), 0)
    assert.deepEqual(await detail.locator('.collection-track').first().locator('.track-badge').allTextContents(), ['NAS', '无损'])
    await assertColumnOrder(detail.locator('.collection-track').first(), ['.collection-track-duration', '.collection-track-size', '.collection-menu-trigger'])
    assert.equal(await detail.locator('.collection-track-size').last().textContent(), '0.9 MB')
    await detail.locator('.collection-hero-play').click()
    const player = page.getByRole('region', { name: '迷你播放器' })
    await player.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await player.getByText(newest.title, { exact: true }).first().waitFor()
    await openActions(detail, newest)
    await expectActions(page, [...songActions, '从歌单移除'])
    await page.keyboard.press('Escape')
    await page.screenshot({ path: join(screenshots, 'playlist-desktop-dark.png') })

    const mobile = await browser.newContext({ ...devices['Pixel 7'], colorScheme: 'dark', storageState: await desktop.storageState() })
    const mobilePage = await mobile.newPage()
    await mobilePage.route(detailApi, mockDetails)
    await mobilePage.goto(`${origin}/#/playlists`)
    const playlistLink = name => mobilePage.getByRole('link', { name: new RegExp(name.replace(' · ', '.*')) })
    await playlistLink(playlistName).waitFor()
    assert.equal(await playlistLink(playlistName).locator('.cover img').getAttribute('src'), autoArt)
    await playlistLink(playlistName).click()
    const mobileDetail = mobilePage.locator('.collection-owned')
    await mobileDetail.locator('.collection-track').last().waitFor()
    assert.deepEqual(await titleOrder(mobileDetail), membershipOrder)
    const mobileHeader = mobileDetail.locator('.collection-track-header')
    await mobileHeader.getByText('歌曲', { exact: true }).waitFor()
    await mobileHeader.getByText('专辑', { exact: true }).waitFor({ state: 'hidden' })
    await mobileHeader.getByText('大小', { exact: true }).waitFor()
    await mobilePage.getByRole('button', { name: '返回上一页', exact: true }).waitFor()
    await mobilePage.waitForFunction(() => {
      const image = document.querySelector('.collection-hero-cover img')
      return image?.naturalWidth > 0 && getComputedStyle(image).opacity === '1'
    })
    assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    await assertColumnOrder(mobileDetail.locator('.collection-track').first(), ['.collection-track-duration', '.collection-track-size', '.collection-menu-trigger'])
    const rowControls = mobileDetail.locator('.collection-track').first().getByRole('button', { name: /收藏|更多操作/ })
    assert.equal(await rowControls.count(), 2)
    for (const button of await rowControls.all()) {
      const box = await button.boundingBox()
      assert.ok(box && box.width >= 44 && box.height >= 44)
    }
    await mobilePage.screenshot({ path: join(screenshots, 'playlist-mobile-dark.png') })

    const touchTitle = mobileDetail.getByRole('button', { name: `播放 ${newest.title}`, exact: true })
    await touchTitle.tap({ trial: true })
    const titleBox = await touchTitle.boundingBox()
    const touch = await mobile.newCDPSession(mobilePage)
    const audioState = () => mobilePage.locator('audio').evaluate(audio => ({ paused: audio.paused, src: audio.getAttribute('src') }))
    const audioBeforeLongPress = await audioState()
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart',
      touchPoints: [{ x: titleBox.x + titleBox.width / 2, y: titleBox.y + titleBox.height / 2 }] })
    try {
      const longPressMenu = await expectActions(mobilePage, [...songActions, '从歌单移除'])
      assert.equal(await browserSongDownload(longPressMenu).isEnabled(), true)
    } finally {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await touch.detach()
    }
    assert.deepEqual(await audioState(), audioBeforeLongPress)
    await mobilePage.keyboard.press('Escape')

    const settingsButton = mobileDetail.getByRole('button', { name: '歌单更多操作', exact: true })
    await settingsButton.click()
    const settings = await expectActions(mobilePage, ['修改歌单名称', '删除歌单'])
    await mobilePage.screenshot({ path: join(screenshots, 'playlist-mobile-management.png') })
    await settings.getByRole('menuitem', { name: '修改歌单名称', exact: true }).click()
    const rename = mobilePage.getByRole('dialog', { name: '修改歌单名称', exact: true })
    assert.equal(await rename.getByLabel('歌单名称').inputValue(), playlistName)
    await rename.getByLabel('歌单名称').fill(renamed)
    await rename.getByRole('button', { name: '保存', exact: true }).click()
    await mobileDetail.getByRole('heading', { name: renamed, exact: true }).waitFor()

    const songRow = mobileDetail.locator('.collection-track').filter({ has: mobilePage.getByRole('button', { name: `播放 ${newest.title}`, exact: true }) })
    await songRow.getByRole('button', { name: '收藏', exact: true }).click()
    await songRow.getByRole('button', { name: '取消收藏', exact: true }).waitFor()
    await openActions(mobileDetail, newest)
    const songMenu = await expectActions(mobilePage, [...songActions, '从歌单移除'])
    await mobilePage.screenshot({ path: join(screenshots, 'playlist-mobile-song-menu.png') })
    await songMenu.getByRole('menuitem', { name: '添加至歌单', exact: true }).click()
    const chooser = mobilePage.getByRole('dialog', { name: '添加至歌单', exact: true })
    await chooser.getByRole('button', { name: /独立收藏备份.*已添加/, disabled: true }).waitFor()
    await mobilePage.keyboard.press('Escape')
    await chooser.waitFor({ state: 'hidden' })
    await mobilePage.waitForFunction(label => document.activeElement?.getAttribute('aria-label') === label, `${newest.title} 更多操作`)
    await openActions(mobileDetail, newest)
    await songMenu.getByRole('menuitem', { name: '查看歌手', exact: true }).click()
    await mobilePage.locator('.local-artist-page').getByRole('heading', { name: newest.artists[0].name, exact: true }).waitFor()
    await mobilePage.getByRole('button', { name: '返回上一页', exact: true }).click()
    await mobileDetail.getByRole('heading', { name: renamed, exact: true }).waitFor()
    await openActions(mobileDetail, newest)
    await songMenu.getByRole('menuitem', { name: '查看专辑', exact: true }).click()
    await mobilePage.getByRole('heading', { name: newest.album, exact: true }).waitFor()
    await mobilePage.getByRole('button', { name: '返回上一页', exact: true }).click()
    await mobileDetail.getByRole('heading', { name: renamed, exact: true }).waitFor()

    const confirmMembership = mobilePage.getByRole('dialog', { name: '从歌单移除', exact: true })
    const removeTrack = async track => {
      await openActions(mobileDetail, track)
      await songMenu.getByRole('menuitem', { name: '从歌单移除', exact: true }).click()
      await confirmMembership.getByRole('button', { name: '确认移除', exact: true }).click()
      await mobileDetail.getByRole('button', { name: `播放 ${track.title}`, exact: true }).waitFor({ state: 'hidden' })
    }
    await removeTrack(newest)
    await mobilePage.waitForFunction(name => document.activeElement?.matches('h1') && document.activeElement.textContent === name, renamed)
    // Keep a real membership whose track data is unavailable. Removing a visible row
    // must not remove either the hidden membership or a track in an independent list.
    hideUnavailable = true
    await mobilePage.reload()
    await mobileDetail.locator('.collection-track').first().waitFor()
    assert.deepEqual(await titleOrder(mobileDetail), [middle.title])
    await removeTrack(middle)
    const [remaining, otherPlaylist, favorites, audio] = await Promise.all([
      mobile.request.get(detailApi).then(response => response.json()),
      mobile.request.get(`${origin}/api/v1/playlists/${other.id}`).then(response => response.json()),
      mobile.request.get(`${origin}/api/v1/favorites`).then(response => response.json()),
      mobile.request.get(new URL(newest.audioUrl, origin).href, { headers: { Range: 'bytes=0-15' } }),
    ])
    assert.deepEqual(remaining.trackIds, [oldest.id])
    assert.deepEqual(otherPlaylist.trackIds, [newest.id])
    assert.deepEqual(favorites.tracks.map(track => track.id), [newest.id])
    assert.equal(audio.status(), 206)
    assert.equal((await audio.body()).length, 16)
    await mobilePage.getByRole('button', { name: '返回上一页', exact: true }).click()
    await mobilePage.waitForURL(`${origin}/#/playlists`)
    await playlistLink(renamed).click()
    const openDelete = async () => {
      await settingsButton.click()
      await mobilePage.getByRole('menuitem', { name: '删除歌单', exact: true }).click()
      const deleteDialog = mobilePage.getByRole('dialog', { name: `删除歌单「${renamed}」？`, exact: true })
      await deleteDialog.waitFor()
      assert.deepEqual(await deleteDialog.getByRole('button').allTextContents().then(items => items.map(text => text.trim())), ['取消', '删除歌单'])
      assert.equal(await deleteDialog.locator('p').count(), 0)
      return deleteDialog
    }
    await (await openDelete()).getByRole('button', { name: '取消', exact: true }).click()
    await mobileDetail.getByRole('heading', { name: renamed, exact: true }).waitFor()
    await (await openDelete()).getByRole('button', { name: '删除歌单', exact: true }).click()
    await mobilePage.getByRole('button', { name: '撤销', exact: true }).click()
    await playlistLink(renamed).waitFor()
    assert.deepEqual((await (await mobile.request.get(detailApi)).json()).trackIds, [oldest.id])
  } finally {
    await browser.close()
  }
})

test('desktop playback and collections, shared mobile state and responsive screenshots', { timeout: 95_000 }, async () => {
  await mkdir(screenshots, { recursive: true })
  const browser = await chromium.launch()
  try {
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 960 }, colorScheme: 'dark' })
    const page = await desktop.newPage()
    const pageErrors = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    assert.equal((await desktop.request.get(`${origin}/api/v1/library/stats`)).status(), 401)
    await login(page)
    const recentTrack = trackRow(page).getByRole('button', { name: `播放 ${trackName}`, exact: true })
    await recentTrack.waitFor()
    const stats = await (await desktop.request.get(`${origin}/api/v1/library/stats`)).json()
    assert.equal(stats.total, 3)
    assert.ok(stats.albumCount >= 1 && stats.artistCount >= 1 && stats.sizeBytes > 0)
    await page.screenshot({ path: join(screenshots, 'desktop-dark.png') })

    const audio = page.waitForResponse((response) => response.url().includes('/audio?revision=') && response.ok())
    await recentTrack.click()
    assert.ok([200, 206].includes((await audio).status()))
    const desktopPlayer = page.getByRole('region', { name: '迷你播放器' })
    await desktopPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await checkPlayingBars(trackRow(page), true)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await checkPlayingBars(trackRow(page), false)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await desktopPlayer.getByRole('button', { name: '顺序播放', exact: true }).click()
    await desktopPlayer.getByRole('button', { name: '单曲循环', exact: true }).click()
    await desktopPlayer.getByRole('button', { name: '随机播放', exact: true }).click()
    await desktopPlayer.getByRole('button', { name: '顺序播放', exact: true }).waitFor()
    assert.equal(await desktopPlayer.locator('.mode-button').count(), 1)

    await trackRow(page).getByRole('button', { name: '收藏', exact: true }).click()
    await trackRow(page).getByRole('button', { name: '取消收藏', exact: true }).waitFor()
    async function addRecentToPlaylist() {
      await trackRow(page).getByRole('button', { name: `${trackName} 更多操作`, exact: true }).click()
      const actions = page.getByRole('menu', { name: `${trackName} 更多操作`, exact: true })
      assert.deepEqual(await menuItemTexts(actions), songActions)
      await actions.getByRole('menuitem', { name: '添加至歌单', exact: true }).click()
    }
    await addRecentToPlaylist()
    const dialog = page.getByRole('dialog', { name: '添加至歌单' })
    await dialog.getByRole('button', { name: '新建歌单' }).click()
    await dialog.getByLabel('歌单名称').fill('海边散步')
    await dialog.getByRole('button', { name: '创建并添加' }).click()
    await dialog.waitFor({ state: 'hidden' })
    await addRecentToPlaylist()
    const alreadyAdded = dialog.getByRole('button', { name: /海边散步.*已添加/ })
    await alreadyAdded.waitFor()
    assert.equal(await alreadyAdded.isDisabled(), true)
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()

    const favorites = await (await desktop.request.get(`${origin}/api/v1/favorites`)).json()
    assert.equal(favorites.tracks[0].title, trackName)
    const byteRange = await desktop.request.get(new URL(favorites.tracks[0].audioUrl, origin).href, { headers: { Range: 'bytes=0-15' } })
    assert.equal(byteRange.status(), 206)
    assert.equal((await byteRange.body()).length, 16)
    const playlists = await (await desktop.request.get(`${origin}/api/v1/playlists`)).json()
    assert.deepEqual(playlists.playlists[0].trackIds, [favorites.tracks[0].id])
    const playlist = page.getByRole('link', { name: '海边散步', exact: true })
    await playlist.waitFor()
    await page.getByRole('button', { name: '海边散步 更多操作' }).click()
    await page.getByRole('menuitem', { name: '修改歌单名称', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '修改歌单名称' })
    await settings.getByLabel('歌单名称').fill('海边收藏')
    await settings.getByRole('button', { name: '保存' }).click()
    await page.getByRole('link', { name: '海边收藏', exact: true }).waitFor()
    await page.getByRole('link', { name: '曲库', exact: true }).click()
    await page.getByRole('heading', { name: '曲库', exact: true }).waitFor()
    await page.getByPlaceholder('搜索歌手').fill('池袋西口')
    await page.locator('.entity-toolbar').getByRole('button', { name: '搜索', exact: true }).click()
    await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('q') === '池袋西口')
    await page.getByRole('button', { name: '入库时间降序，切换为升序' }).click()
    await page.waitForURL(url => new URLSearchParams(url.hash.split('?')[1]).get('direction') === 'asc')
    const artistGrid = page.locator('.artist-grid')
    await artistGrid.getByRole('link', { name: '池袋西口', exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'library-artists.png') })
    const audioBefore = await page.locator('audio').evaluate(audio => ({ url: audio.currentSrc, time: audio.currentTime }))
    await artistGrid.getByRole('link', { name: '池袋西口', exact: true }).click()
    await page.getByRole('heading', { name: '池袋西口', exact: true }).waitFor()
    const artistDetails = page.locator('.local-artist-page')
    await artistDetails.locator('.collection-track').first().waitFor()
    await artistDetails.locator('.catalog-sort-button svg').waitFor()
    await artistDetails.getByRole('region', { name: '本地专辑', exact: true }).getByRole('link', { name: '海边电台', exact: true }).click()
    await page.getByRole('heading', { name: '海边电台', exact: true }).waitFor()
    const albumDetails = page.locator('.local-album-page')
    await albumDetails.locator('.collection-track-title').last().waitFor()
    assert.deepEqual(await albumDetails.locator('.collection-track-title').allTextContents(), ['晨雾', '夜航', '海岸线'])
    assert.equal(await albumDetails.locator('.collection-track-header .collection-track-album').count(), 0)
    assert.equal(await albumDetails.locator('.collection-track .collection-track-album').count(), 0)
    const direct = await desktop.newPage()
    await direct.goto(page.url())
    await direct.getByRole('heading', { name: '海边电台', exact: true }).waitFor()
    const albumSort = direct.locator('.collection-hero .catalog-sort-button')
    assert.equal(await albumSort.innerText(), '正序')
    await albumSort.click()
    await direct.locator('.collection-track-title').first().getByText('海岸线', { exact: true }).waitFor()
    assert.equal(await albumSort.innerText(), '倒序')
    // The restored track keeps its list position even while the paused bars replace its number.
    assert.deepEqual(await direct.locator('.collection-track').evaluateAll(rows => rows.map(row => row.value)), [3, 2, 1])
    await checkPlayingBars(direct.locator('.collection-track').first(), false)
    assert.deepEqual(await direct.locator('.collection-track:not([aria-current]) .collection-track-number > span').allTextContents(), ['2', '1'])
    await direct.goBack()
    await direct.locator('.collection-track-title').first().getByText('晨雾', { exact: true }).waitFor()
    await direct.getByRole('button', { name: '返回上一页' }).click()
    await direct.getByRole('button', { name: '专辑', pressed: true }).waitFor()
    await direct.close()
    const albumRow = albumDetails.locator('.collection-track').first()
    const [trackInfo, quality, actions] = await Promise.all([
      albumRow.locator('.collection-track-title').boundingBox(),
      albumRow.locator('.collection-track-quality').boundingBox(),
      albumRow.locator('.collection-menu-trigger').boundingBox(),
    ])
    assert.ok(quality.x > trackInfo.x + trackInfo.width && quality.x + quality.width < actions.x)
    assert.equal(await albumRow.locator('.collection-track-quality .track-badge').count(), 2)
    assert.deepEqual(await albumRow.locator('.track-quality > span').allTextContents(), ['NAS', '无损'])
    await assertColumnOrder(albumRow, ['.collection-track-duration', '.collection-track-size', '.collection-menu-trigger'])
    assert.equal(await albumRow.locator('.nas-badge').evaluate(el => getComputedStyle(el).fontWeight), '400')
    assert.equal(await albumRow.locator('.track-badge svg').count(), 0)
    await page.screenshot({ path: join(screenshots, 'library-album.png') })
    await albumDetails.getByRole('button', { name: '专辑操作', exact: true }).click()
    await page.getByRole('menu').getByText('添加专辑至歌单', { exact: true }).click()
    await page.getByRole('dialog', { name: '添加专辑至歌单' }).getByRole('button', { name: '海边收藏' }).click()
    await page.getByRole('dialog', { name: '添加专辑至歌单' }).waitFor({ state: 'hidden' })
    const updatedPlaylist = await (await desktop.request.get(`${origin}/api/v1/playlists`)).json()
    assert.equal(updatedPlaylist.playlists[0].trackIds.length, 3)
    await albumDetails.locator('.collection-track').filter({ hasText: '夜航' }).getByRole('link', { name: '静海', exact: true }).click()
    await page.getByRole('heading', { name: '静海', exact: true }).waitFor()
    await page.getByRole('button', { name: '返回上一页' }).click()
    await page.getByRole('heading', { name: '海边电台', exact: true }).waitFor()
    await page.getByRole('button', { name: '返回上一页' }).click()
    await artistDetails.getByRole('heading', { name: '池袋西口', exact: true }).waitFor()
    await page.getByRole('button', { name: '返回上一页' }).click()
    await artistGrid.getByRole('link', { name: '池袋西口', exact: true }).waitFor()
    assert.equal(await page.getByPlaceholder('搜索歌手').inputValue(), '池袋西口')
    await page.getByRole('button', { name: '入库时间升序，切换为降序' }).waitFor()
    const audioAfter = await page.locator('audio').evaluate(audio => ({ url: audio.currentSrc, time: audio.currentTime, paused: audio.paused }))
    assert.equal(audioAfter.url, audioBefore.url)
    assert.ok(audioAfter.time >= audioBefore.time && !audioAfter.paused)
    assert.equal(await desktopPlayer.getByRole('button', { name: /^(歌词|正在播放页面)$/ }).count(), 0)
    const nav = page.getByRole('navigation', { name: '侧栏导航' })
    await nav.getByRole('link', { name: 'NAS 下载', exact: true }).waitFor()
    await desktopPlayer.getByRole('button', { name: '打开播放页', exact: true }).click()
    const playing = page.getByRole('region', { name: '正在播放', exact: true })
    await playing.getByRole('button', { name: '潮汐慢慢退去', exact: true }).waitFor()
    const favorite = playing.getByRole('button', { name: '取消收藏', exact: true })
    assert.equal(await favorite.locator('svg').evaluate(icon => getComputedStyle(icon).fill), 'rgb(255, 0, 100)')
    assert.equal(await playing.getByRole('group', { name: '播放视图' }).count(), 0)
    assert.equal(await page.getByRole('slider', { name: '播放进度' }).count(), 1)
    assert.equal(await page.locator('.content-wrap').evaluate(el => getComputedStyle(el).scrollbarWidth), 'none')
    await page.getByRole('status').filter({ hasText: '已将专辑加入歌单' }).waitFor({ state: 'hidden' })
    for (const [width, height] of [[1440, 960], [1024, 680], [1662, 1307]]) {
      await page.setViewportSize({ width, height })
      const [sidebar, art, lyrics, dock] = await Promise.all([
        nav.boundingBox(), playing.locator('.full-cover').boundingBox(),
        playing.getByRole('region', { name: '同步歌词' }).boundingBox(), desktopPlayer.boundingBox(),
      ])
      assert.ok(sidebar.x + sidebar.width <= art.x && art.x + art.width <= lyrics.x)
      assert.ok(art.width >= 160 && Math.abs(art.width - art.height) < 1)
      assert.ok(lyrics.y + lyrics.height <= dock.y + 1)
      await desktopPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
      await page.screenshot({ path: join(screenshots, width === 1440 ? 'desktop-player.png' : 'desktop-player-' + width + '.png') })
    }
    await page.setViewportSize({ width: 1440, height: 960 })
    await nav.getByRole('link', { name: '收藏', exact: true }).click()
    await playing.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: '收藏', exact: true }).waitFor()
    await checkPlayingBars(page.locator('.collection-track[aria-current=true]'), true)
    await desktopPlayer.getByRole('button', { name: trackName, exact: true }).click()
    await playing.waitFor()
    await desktopPlayer.getByRole('button', { name: '播放队列', exact: true }).click()
    const playerQueue = page.getByRole('region', { name: '播放队列' })
    await checkQueueHeader(page, playerQueue)
    assert.equal(await playerQueue.locator('.queue-current strong').textContent(), trackName)
    await checkPlayingBars(playerQueue.locator('.queue-current'), true)
    const initialTitles = await playerQueue.locator('.queue-song strong').allTextContents()
    assert.equal(await playerQueue.getByRole('button', { name: /^(上移|下移|拖动调整队列)$/ }).count(), 0)
    assert.equal(await playerQueue.locator('[draggable="true"]').count(), 0)
    const otherTrack = initialTitles.find(title => title !== trackName)
    await playerQueue.getByRole('button', { name: otherTrack, exact: true }).click()
    await playing.getByRole('heading', { name: otherTrack, exact: true }).waitFor()
    assert.equal(await playerQueue.locator('.queue-current strong').textContent(), otherTrack)
    await playerQueue.getByRole('button', { name: trackName, exact: true }).click()
    await playing.getByRole('heading', { name: trackName, exact: true }).waitFor()
    await playerQueue.getByRole('button', { name: '关闭队列' }).click()
    await playing.locator('.playing-identity').getByRole('link', { name: '池袋西口', exact: true }).click()
    await playing.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: '池袋西口', exact: true }).waitFor()
    await desktopPlayer.getByRole('button', { name: '播放队列', exact: true }).click()
    const queue = page.getByRole('region', { name: '播放队列' })
    await queue.waitFor()
    assert.deepEqual(await queue.locator('.queue-song strong').allTextContents(), initialTitles)
    const [queuedCover, queuedTitle, queuedActions] = await Promise.all([
      queue.locator('.queue-cover').first().boundingBox(),
      queue.locator('.queue-song strong').first().boundingBox(),
      queue.locator('.queue-actions').first().boundingBox(),
    ])
    assert.ok(queuedCover.width >= 40 && queuedCover.x + queuedCover.width <= queuedTitle.x)
    assert.ok(queuedTitle.width >= 150 && queuedTitle.x + queuedTitle.width <= queuedActions.x)
    await page.screenshot({ path: join(screenshots, 'desktop-queue.png') })
    await queue.locator('li').last().getByRole('button', { name: '移出队列', exact: true }).click()
    assert.deepEqual(await queue.locator('li .queue-song strong').allTextContents(), initialTitles.slice(0, -1))
    await queue.getByRole('link', { name: '海边电台', exact: true }).first().click()
    await queue.waitFor({ state: 'hidden' })
    await page.getByRole('heading', { name: '海边电台', exact: true }).waitFor()
    await desktopPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await page.reload()
    await desktopPlayer.getByRole('button', { name: '播放', exact: true }).waitFor()
    await desktopPlayer.getByText(trackName, { exact: true }).waitFor()
    assert.equal(await desktopPlayer.getByRole('button', { name: '暂停', exact: true }).count(), 0)
    await page.getByRole('button', { name: '下载 APP' }).click()
    const appDownloads = page.getByRole('dialog', { name: '下载 overtone' })
    await appDownloads.getByText('暂未发布', { exact: true }).first().waitFor()
    assert.equal(await appDownloads.getByText('暂未发布', { exact: true }).count(), 2)
    await appDownloads.getByRole('button', { name: '关闭', exact: true }).click()
    await page.route('**/api/v1/app-downloads', route => route.fulfill({ json: {
      android: { status: 'ready', versionName: '1.1.0', size: 6_300_000, downloadPath: '/download/mymusic.apk' },
      windows: { status: 'ready', versionName: '1.8.0', size: 97_000_000, downloadPath: '/download/windows/overtone-setup.exe' },
    } }))
    await page.getByRole('button', { name: '下载 APP' }).click()
    await appDownloads.getByRole('link', { name: '下载 APK', exact: true }).waitFor()
    assert.equal(await appDownloads.getByRole('link', { name: '下载 APK', exact: true }).getAttribute('href'), '/download/mymusic.apk')
    assert.equal(await appDownloads.getByRole('link', { name: '下载 Windows 安装包', exact: true }).getAttribute('href'), '/download/windows/overtone-setup.exe')
    await appDownloads.getByText('Windows 10/11 · x64', { exact: true }).waitFor()
    assert.equal(await appDownloads.locator('img').count(), 0)
    await page.screenshot({ path: join(screenshots, 'desktop-download-apps.png') })
    await page.keyboard.press('Escape')
    await appDownloads.waitFor({ state: 'hidden' })
    assert.deepEqual(pageErrors, [])

    const mobile = await browser.newContext({ ...devices['Pixel 7'], colorScheme: 'light' })
    const phone = await mobile.newPage()
    await phone.addInitScript(() => localStorage.setItem('mymusic:volume', '0'))
    await login(phone)
    assert.equal(await phone.getByRole('button', { name: '下载 APP' }).count(), 0)
    await phone.goto(origin + '/#/?download=app')
    await phone.reload()
    await phone.getByRole('dialog', { name: '下载 overtone' }).getByRole('button', { name: '关闭' }).click()
    await trackRow(phone).getByRole('button', { name: '取消收藏', exact: true }).waitFor()
    assert.equal(await trackRow(phone).locator('.metadata-link').count(), 0)
    await trackRow(phone).locator('.track-album-inline').getByText('海边电台', { exact: true }).tap()
    await phone.getByRole('heading', { name: '随机听点什么' }).waitFor()
    await phone.screenshot({ path: join(screenshots, 'mobile-dark.png') })
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await trackRow(phone).getByRole('button', { name: '播放 海岸线', exact: true }).click()
    const miniPlayer = phone.getByRole('region', { name: '迷你播放器' })
    await miniPlayer.getByText(trackName, { exact: true }).waitFor()
    assert.equal(await miniPlayer.locator('.metadata-link').count(), 0)
    await phone.getByRole('button', { name: '打开全屏播放器' }).click()
    const nowPlaying = phone.getByRole('dialog', { name: '正在播放' })
    await nowPlaying.getByText('潮汐慢慢退去', { exact: true }).waitFor()
    await nowPlaying.getByRole('link', { name: '池袋西口', exact: true }).waitFor()
    await phone.screenshot({ path: join(screenshots, 'mobile-player.png') })
    const largeCover = await nowPlaying.locator('.full-cover').boundingBox()
    await lyricPreview(nowPlaying).tap()
    const lyricHeight = await nowPlaying.getByRole('region', { name: '同步歌词' }).boundingBox()
    const coverHeight = await nowPlaying.locator('.full-cover').boundingBox()
    assert.ok(lyricHeight.height > 200 && lyricHeight.height > coverHeight.height)
    assert.ok(largeCover.width > coverHeight.width * 2)
    assert.equal(await nowPlaying.getByText(/kbps/).count(), 0)
    assert.equal(await nowPlaying.getByRole('button', { name: '封面', exact: true }).count(), 0)
    await nowPlaying.getByRole('button', { name: '播放队列', exact: true }).click()
    const phoneQueueRegion = nowPlaying.getByRole('region', { name: '播放队列' })
    await checkQueueHeader(phone, phoneQueueRegion)
    assert.equal(await phoneQueueRegion.locator('.metadata-link').count(), 0)
    const phoneQueue = await phoneQueueRegion.boundingBox()
    const controls = nowPlaying.locator('.transport button')
    assert.equal(await controls.count(), 5)
    const centers = await controls.evaluateAll(buttons => buttons.map(button => {
      const rect = button.getBoundingClientRect()
      return rect.y + rect.height / 2
    }))
    assert.ok(Math.max(...centers) - Math.min(...centers) <= 1)
    assert.ok(phoneQueue && phoneQueue.y + phoneQueue.height <= centers[2])
    assert.equal(await nowPlaying.getByRole('button', { name: /静音/ }).count(), 0)
    assert.equal(await phone.locator('audio').evaluate(el => el.volume), 1)
    assert.equal(await phone.evaluate(() => localStorage.getItem('mymusic:volume')), '0')
    await nowPlaying.getByRole('button', { name: '暂停', exact: true }).click()
    await nowPlaying.getByRole('button', { name: '播放', exact: true }).click()
    await nowPlaying.getByRole('button', { name: '关闭队列', exact: true }).click()
    await nowPlaying.getByRole('region', { name: '同步歌词' }).waitFor()
    const pause = await nowPlaying.getByRole('button', { name: '暂停', exact: true }).boundingBox()
    const panel = await nowPlaying.boundingBox()
    assert.ok(pause && panel && panel.y + panel.height - (pause.y + pause.height) < 120)

    await nowPlaying.locator('.playing-identity').getByRole('link', { name: '海边电台', exact: true }).click()
    await phone.getByRole('heading', { name: '海边电台', exact: true }).waitFor()
    await phone.screenshot({ path: join(screenshots, 'mobile-album.png') })
    assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await phone.getByRole('button', { name: '返回上一页' }).click()
    await phone.getByRole('heading', { name: '随机听点什么' }).waitFor()

  } finally {
    await browser.close()
  }
})

test('Web defaults to black and floating panels respect transparency preferences', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 }, colorScheme: 'light' })
    await login(page)
    const primary = page.getByRole('button', { name: '随机播放全部' })
    const buttonColors = button => button.evaluate(el => {
      const style = getComputedStyle(el)
      return [style.backgroundColor, style.color]
    })
    const inkOnLight = ['rgb(239, 239, 240)', 'rgb(23, 23, 25)']
    assert.deepEqual(await buttonColors(primary), inkOnLight)
    assert.equal(await page.locator('html').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(16, 16, 18)')
    assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#101012')
    await page.screenshot({ path: join(screenshots, 'web-default-black.png') })

    await page.getByRole('button', { name: '下载 APP' }).click()
    const dialog = page.getByRole('dialog', { name: '下载 overtone' })
    await dialog.waitFor()
    const filter = () => dialog.evaluate(el => getComputedStyle(el).backdropFilter)
    assert.match(await filter(), /blur\(/)
    const media = await page.context().newCDPSession(page)
    for (const [name, value] of [['prefers-reduced-transparency', 'reduce'], ['forced-colors', 'active']]) {
      await media.send('Emulation.setEmulatedMedia', { features: [{ name, value }] })
      assert.equal(await filter(), 'none')
    }
    await media.send('Emulation.setEmulatedMedia', { features: [] })
    await dialog.getByRole('button', { name: '关闭', exact: true }).click()
    await trackRow(page).getByRole('button', { name: `播放 ${trackName}`, exact: true }).click()
    const bar = page.getByRole('region', { name: '迷你播放器' })
    await bar.getByRole('button', { name: '打开播放页' }).click()
    const player = page.getByRole('region', { name: '正在播放', exact: true })
    await player.waitFor()
    assert.equal(await player.evaluate(el => getComputedStyle(el).getPropertyValue('--accent').trim().toLowerCase()), '#f1f1f2')
    assert.deepEqual(await buttonColors(bar.getByRole('button', { name: '暂停', exact: true })), inkOnLight)
  } finally { await browser.close() }
})

test('MiSans is embedded with real Chinese regular and semibold faces on PC and Web', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    for (const platform of ['web', 'windows']) {
      const page = await browser.newPage({ viewport: { width: 1168, height: 800 } })
      try {
        if (platform === 'windows') await page.addInitScript(() => {
          window.overtoneDesktop = {
            getConnectionState: async () => ({ revision: 1, active: 'lan', status: 'lan',
              routes: { lan: { url: location.origin, status: 'reachable' }, wan: { url: location.origin, status: 'unknown' } } }),
            getAppVersion: async () => ({ versionName: '1.8.14', versionCode: 13 }),
            checkUpdate: async () => null, syncPlaylists: async () => {}, protect: async () => {},
            onOfflineChanged: () => () => {},
            listOffline: async () => ({ tracks: [], playlists: [], pinnedIds: [], pending: [], usedBytes: 0, limitBytes: 0 }),
          }
        })
        await login(page)
        await page.waitForFunction(async () => {
          const faces = await Promise.all([document.fonts.load('400 14px MiSans', '海岸线'), document.fonts.load('600 24px MiSans', '最近添加')])
          return faces.every(group => group.some(face => face.status === 'loaded'))
        })
        const cdp = await page.context().newCDPSession(page)
        await cdp.send('DOM.enable')
        await cdp.send('CSS.enable')
        const dom = (await cdp.send('DOM.getDocument')).root.nodeId
        for (const [selector, weight] of [['.overtone-recent h2','600'], ['.overtone-recent .track-artist','400']]) {
          const element = page.locator(selector).first()
          await element.waitFor()
          assert.equal(await element.evaluate(el => getComputedStyle(el).fontWeight), weight)
          const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: dom, selector })
          const { fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId })
          assert.ok(fonts.some(font => font.isCustomFont && /MiSans/i.test(font.familyName) && font.glyphCount > 0), [platform,selector,JSON.stringify(fonts)])
        }
        await trackRow(page).getByRole('button', { name: `播放 ${trackName}`, exact: true }).click()
        const bar = page.getByRole('region', { name: '迷你播放器' })
        await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
        await bar.getByRole('button', { name: '播放队列', exact: true }).click()
        const queue = page.getByRole('region', { name: '播放队列' })
        await checkQueueHeader(page, queue, platform === 'windows')
        await queue.locator('.queue-list li').last().waitFor()
        assert.equal(await queue.getByRole('button', { name: /^(上移|下移|拖动调整队列)$/ }).count(), 0)
        await page.screenshot({ path: join(screenshots, `misans-queue-${platform}.png`), animations: 'disabled' })
        await queue.getByRole('button', { name: '关闭队列' }).click()
        await page.goto(origin + '/#/me')
        await page.getByText('界面字体 MiSans，由小米提供。', { exact: true }).waitFor()
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})

test('brand-first login stays accessible in both themes and remains usable on a short screen', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const pc = await browser.newPage({ viewport: { width: 1024, height: 700 }, colorScheme: 'light' })
    await pc.addInitScript(() => {
      let available = true
      let revision = 1
      window.testLoginConnection = value => {
        available = value
        revision++
        document.dispatchEvent(new Event('visibilitychange'))
      }
      window.overtoneDesktop = {
        getConnectionState: async () => ({ revision, active: 'lan', status: available ? 'lan' : 'unavailable',
          routes: { lan: { url: location.origin, status: available ? 'reachable' : 'unavailable' }, wan: { url: location.origin, status: 'unknown' } } }),
        setAppearance: async light => { window.testCaptionLight = light },
        getAppVersion: async () => ({ versionName: '1.8.13', versionCode: 12 }),
        checkUpdate: async () => null, syncPlaylists: async () => {}, protect: async () => {},
      }
    })
    await pc.goto(origin)
    const main = pc.locator('.login-page')
    const brand = main.getByRole('img', { name: 'overtone' })
    const field = main.getByLabel('用户名', { exact: true })
    const toggle = main.getByRole('button', { name: '柔白主题', exact: true })
    await field.waitFor()
    const styles = await main.locator('.login-form').evaluate(form => {
      const style = getComputedStyle(form)
      return [style.backgroundColor, style.borderTopWidth]
    })
    assert.deepEqual(styles, ['rgba(0, 0, 0, 0)', '0px'])
    const geometry = await main.evaluate(element => {
      const logo = element.querySelector('.login-brand img').getBoundingClientRect()
      const field = element.querySelector('input').getBoundingClientRect()
      const utilities = element.querySelector('.entry-actions').getBoundingClientRect()
      return { logoWidth: logo.width, logoCenter: logo.x + logo.width / 2,
        fieldCenter: field.x + field.width / 2, viewportCenter: innerWidth / 2, utilitiesRight: utilities.right }
    })
    assert.ok(geometry.logoWidth >= 230)
    assert.ok(Math.abs(geometry.logoCenter - geometry.fieldCenter) <= 1)
    assert.ok(Math.abs(geometry.logoCenter - geometry.viewportCenter) <= 1)
    assert.ok(geometry.utilitiesRight <= 1024 - 144)
    assert.equal(await pc.locator('html').getAttribute('data-theme'), 'dark')
    await pc.waitForFunction(() => document.querySelector('.login-brand img')?.naturalWidth > 0)
    const lan = main.getByRole('button', { name: '内网 · 已连接', exact: true })
    await lan.waitFor()
    assert.equal((await lan.textContent()).trim(), '内网连接')
    await pc.screenshot({ path: join(screenshots, 'brand-login-windows-dark.png'), animations: 'disabled' })
    const outage = main.getByRole('button', { name: '连接不可用', exact: true })
    await pc.evaluate(() => window.testLoginConnection(false))
    await outage.click()
    const routes = pc.locator('dialog.route-popover')
    await routes.waitFor()
    await routes.getByRole('button', { name: '关闭', exact: true }).click()
    await routes.waitFor({ state: 'hidden' })
    await pc.evaluate(() => window.testLoginConnection(true))
    await outage.waitFor({ state: 'hidden' })
    await lan.waitFor()
    await toggle.click()
    await pc.waitForFunction(() => window.testCaptionLight === true)
    assert.equal(await brand.evaluate(img => getComputedStyle(img).filter), 'brightness(0)')
    await pc.reload()
    await field.waitFor()
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
    await pc.waitForFunction(() => document.querySelector('.login-brand img')?.naturalWidth > 0)
    await pc.mouse.move(10, 110)
    await pc.screenshot({ path: join(screenshots, 'brand-login-windows-light.png'), animations: 'disabled' })

    const auth = '**/api/v1/auth/login'
    await pc.route(auth, route => route.fulfill({ status: 400, json: { detail: '请检查用户名后重试' } }), { times: 1 })
    await field.fill(username)
    await field.press('Enter')
    await main.getByRole('alert').getByText('请检查用户名后重试', { exact: true }).waitFor()
    assert.equal(await field.inputValue(), username)
    await main.getByRole('button', { name: '登录', exact: true }).click()
    await pc.getByRole('button', { name: '随机播放全部', exact: true }).waitFor()

    const phone = await browser.newPage({ viewport: { width: 360, height: 432 }, isMobile: true, hasTouch: true })
    await phone.goto(origin)
    await phone.getByLabel('用户名', { exact: true }).waitFor()
    const layout = await phone.locator('.login-page').evaluate(element => {
      const content = element.querySelector('.login-content').getBoundingClientRect()
      const button = element.querySelector('button[type=submit]').getBoundingClientRect()
      const utilities = element.querySelector('.entry-actions').getBoundingClientRect()
      return { buttonHeight: button.height, buttonBottom: button.bottom, contentTop: content.top,
        utilitiesBottom: utilities.bottom, width: document.documentElement.scrollWidth, viewport: innerWidth }
    })
    assert.ok(layout.width <= layout.viewport && layout.contentTop > layout.utilitiesBottom && layout.buttonHeight >= 48 && layout.buttonBottom < 432)
    await phone.screenshot({ path: join(screenshots, 'brand-login-mobile-web.png') })
    await login(phone)
  } finally { await browser.close() }
})

test('desktop playback keeps the idle dock and puts full-width seeking above the centered transport', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    for (const platform of ['web', 'windows']) {
      const windows = platform === 'windows'
      const page = await browser.newPage({ viewport: { width: windows ? 1100 : 1240, height: 760 }, colorScheme: 'dark' })
      try {
        if (windows) await page.addInitScript(() => {
          const connection = { revision: 1, active: 'lan', status: 'lan',
            routes: { lan: { url: location.origin, status: 'reachable' }, wan: { url: location.origin, status: 'unknown' } } }
          window.overtoneDesktop = {
            getAppVersion: async () => ({ versionName: '1.8.13', versionCode: 12 }),
            getSessionState: async () => ({ hasSession: true }),
            getConnectionState: async () => connection, checkUpdate: async () => null,
            syncPlaylists: async () => {}, protect: async () => {},
            taskbar: {
              getVisible: async () => true, getPlacement: async () => true, publish: async () => {},
              onVisibility: () => () => {}, onPlacement: () => () => {}, onCommand: () => () => {},
            },
          }
        })
        await login(page)
        const bar = page.getByRole('region', { name: '迷你播放器' })
        const slider = bar.getByRole('slider', { name: '播放进度' })
        await bar.getByText('未在播放', { exact: true }).waitFor()
        assert.equal(await slider.isDisabled(), true)
        assert.equal(await bar.getByRole('button', { name: '播放', exact: true }).isDisabled(), true)
        const idleDock = await bar.boundingBox()
        assert.ok(idleDock)
        await trackRow(page).getByRole('button', { name: `播放 ${trackName}`, exact: true }).click()
        await bar.getByRole('button', { name: '暂停', exact: true }).waitFor()
        assert.deepEqual(await bar.boundingBox(), idleDock)
        await page.waitForFunction(() => {
          const range = document.querySelector('.bar-transport .range')
          return range && Number(range.max) > 20_000
        })
        await slider.fill('24000')
        await bar.getByRole('button', { name: '暂停', exact: true }).click()
        await bar.getByRole('button', { name: '播放', exact: true }).waitFor()
        await checkPlayingBars(trackRow(page), false)
        async function verifyAlignment() {
          const dock = await bar.boundingBox()
          const cover = await bar.locator('.player-cover-anchor').boundingBox()
          assert.equal(cover.x, dock.x)
          assert.equal(cover.y, dock.y)
          assert.equal(cover.height, dock.height)
          assert.equal(cover.width, cover.height)
          assert.ok(await bar.locator('.dock-title strong').evaluate(title => title.scrollWidth <= title.clientWidth + 1))
          await assertColumnOrder(bar, ['.player-cover-anchor', '.playing-summary', '.bar-favorites [aria-pressed]', '.bar-favorites [aria-label="添加至歌单"]'])
          assert.deepEqual(await bar.locator('.dock-title .track-badge').allTextContents(), ['NAS', '无损'])
          const geometry = await bar.locator('.bar-transport').evaluate(element => {
            const track = element.querySelector('input').getBoundingClientRect()
            const dock = element.closest('.playback-bar').getBoundingClientRect()
            const controls = Array.from(element.querySelectorAll('.transport > button')).map(button => {
              const { x, y, width, height } = button.getBoundingClientRect()
              const center = x + width / 2
              return { center, top: y, bottom: y + height, width, height,
                hit: document.elementFromPoint(center, y + height / 2)?.closest('button') === button }
            })
            return { start: track.x, end: track.right, trackTop: track.top, trackBottom: track.bottom,
              dockLeft: dock.x, dockRight: dock.right, dockTop: dock.top, dockCenter: dock.x + dock.width / 2, controls }
          })
          const { controls, start, end, trackTop, trackBottom, dockLeft, dockRight, dockTop, dockCenter } = geometry
          assert.equal(controls.length, 4)
          const [mode, previous, play, next] = controls
          assert.ok(Math.abs(play.center - (start + end) / 2) <= 1)
          assert.ok(Math.abs(play.center - dockCenter) <= 1)
          assert.ok(Math.abs(play.center - previous.center - (next.center - play.center)) <= 1)
          assert.ok(previous.center >= start && next.center <= end)
          assert.ok(previous.center - mode.center >= 48)
          assert.ok(Math.abs(start - dockLeft) <= 2 && Math.abs(end - dockRight) <= 2)
          assert.ok(trackTop <= dockTop + 4 && trackBottom > dockTop)
          assert.ok(controls.every(control => control.width >= 44 && control.height >= 44 && control.top >= trackBottom && control.hit))
          const gaps = controls.slice(1).map((control, i) => control.center - controls[i].center)
          assert.ok(Math.min(...gaps) >= 48)
        }
        await verifyAlignment()
        await bar.screenshot({ path: join(screenshots, `playback-rail-${platform}.png`) })
        const artwork = bar.locator('.player-cover-anchor img')
        await artwork.evaluate(image => image.decode())
        // Sample both directions mid-fade, before the exiting surface unmounts.
        await page.evaluate(() => {
          document.documentElement.style.setProperty('--motion-feedback', '500ms')
          document.documentElement.style.setProperty('--motion-exit', '500ms')
        })
        for (const opening of [true, false]) {
          if (opening) await bar.getByRole('button', { name: '打开播放页', exact: true }).click()
          else {
            const panel = page.locator('.desktop-playing-page')
            await panel.locator('.full-cover').click()
            await panel.locator('h1').click()
            await panel.locator('.lyric-lines button').first().click()
            const body = await panel.locator('.playing-body').boundingBox()
            await page.mouse.move(body.x + 10, body.y + 10)
            await page.mouse.down()
            await page.mouse.move(body.x + 90, body.y + 10, { steps: 3 })
            await page.mouse.up()
            assert.equal(await panel.evaluate(node => node.inert), false)
            await page.mouse.click(body.x + 10, body.y + 10)
          }
          const sample = await page.waitForFunction(entering => {
            const panel = document.querySelector('.desktop-playing-page')
            if (!panel || panel.inert === entering) return
            const opacity = Number(getComputedStyle(panel).opacity)
            if (opacity <= 0 || opacity >= 1) return
            const cover = panel.querySelector('.full-cover')
            const img = document.querySelector('.playback-bar .player-cover-anchor img')
            const header = document.querySelector('.app-header').getBoundingClientRect()
            const background = panel.querySelector('.playing-art-background').getBoundingClientRect()
            const body = panel.querySelector('.playing-body').getBoundingClientRect()
            return {
              stationary: !document.querySelector('.player-cover-flight') && getComputedStyle(cover).visibility === 'visible' &&
                getComputedStyle(cover).transform === 'none' && getComputedStyle(panel).transform === 'none',
              dock: !!img?.naturalWidth && getComputedStyle(img).visibility === 'visible',
              continuous: background.top === header.top && background.bottom >= body.bottom && body.top === header.bottom,
            }
          }, opening, { timeout: 3000 })
          assert.deepEqual(await sample.jsonValue(), { stationary: true, dock: true, continuous: true }, platform)
          if (opening) await page.waitForFunction(() => getComputedStyle(document.querySelector('.desktop-playing-page')).opacity === '1')
          else await page.locator('.desktop-playing-page').waitFor({ state: 'detached' })
        }
        await page.setViewportSize({ width: windows ? 1024 : 761, height: 680 })
        await bar.locator('.bar-transport .progress').evaluate(progress => {
          progress.querySelector('.elapsed').textContent = '0:06'
          progress.querySelector('.duration').textContent = '125:42'
        })
        await verifyAlignment()
        if (!windows) {
          await page.setViewportSize({ width: 390, height: 730 })
          await bar.locator('.bar-compact').getByRole('button', { name: '播放', exact: true }).waitFor()
          assert.equal(await slider.isVisible(), false)
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})

test('Web and Windows share saved black/white themes and a borderless header pair', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    for (const platform of ['web-wide', 'web-narrow', 'windows']) {
      const windows = platform === 'windows'
      const narrow = platform === 'web-narrow'
      const page = await browser.newPage({ viewport: { width: windows ? 1024 : narrow ? 320 : 1240, height: 820 }, colorScheme: 'light' })
      try {
        let webAvailable = true
        if (!windows) await page.route('**/healthz', route => route.fulfill(webAvailable
          ? { json: { service: 'mymusic', lan: false } }
          : { status: 503, json: { detail: '连接不可用' } }))
        if (windows) await page.addInitScript(() => {
          const connection = { revision: 1, active: 'lan', status: 'lan',
            routes: { lan: { url: location.origin, status: 'reachable' }, wan: { url: location.origin, status: 'unknown' } } }
          window.testSetRouteAvailability = available => {
            connection.revision++
            connection.status = available ? 'lan' : 'unavailable'
            connection.routes.lan.status = available ? 'reachable' : 'unavailable'
            document.dispatchEvent(new Event('visibilitychange'))
          }
          window.overtoneDesktop = {
            setAppearance: async light => { window.testCaptionLight = light },
            getAppVersion: async () => ({ versionName: '1.8.12', versionCode: 11 }),
            getSessionState: async () => ({ hasSession: true }),
            getConnectionState: async () => structuredClone(connection), checkUpdate: async () => null,
            syncPlaylists: async () => {}, protect: async () => {}, onOfflineChanged: () => () => {},
            listOffline: async () => ({ tracks: [], playlists: [], pinnedIds: [], usedBytes: 0, limitBytes: 0, pending: [] }),
          }
        })
        await login(page)
        const root = page.locator('html')
        const header = page.locator('.app-header')
        const toggle = header.getByRole('button', { name: '柔白主题', exact: true })
        const network = header.locator('.connection-badge[data-state=reachable]')
        const mark = page.locator(narrow ? '.mobile-mark img' : '.sidebar-brand .wordmark img')
        await toggle.waitFor()
        await network.waitFor()
        await page.waitForFunction(el => getComputedStyle(el).color === 'rgb(242, 242, 244)', await network.elementHandle())
        assert.equal(await root.getAttribute('data-theme'), 'dark')
        assert.equal(await mark.evaluate(icon => getComputedStyle(icon).filter), 'none')
        assert.ok(await toggle.evaluate(button => button.previousElementSibling?.matches('.connection-badge')))
        const controls = await header.locator(':is(.connection-badge, .theme-toggle)').evaluateAll(buttons => buttons.map(button => {
          const style = getComputedStyle(button)
          const { width, height } = button.getBoundingClientRect()
          return [style.borderWidth, style.backgroundColor, width, height]
        }))
        const [connectionControl, themeControl] = controls
        assert.deepEqual(connectionControl.slice(0, 2), ['0px', 'rgba(0, 0, 0, 0)'])
        assert.ok(connectionControl[2] > 44)
        assert.equal(connectionControl[3], 44)
        assert.deepEqual(themeControl, ['0px', 'rgba(0, 0, 0, 0)', 44, 44])
        await page.screenshot({ path: join(screenshots, `theme-header-${platform}-dark.png`) })
        await network.focus()
        await page.keyboard.press('Tab')
        assert.ok(await toggle.evaluate(button => button.matches(':focus-visible')))
        await page.keyboard.press('Enter')
        assert.equal(await root.getAttribute('data-theme'), 'light')
        assert.equal(await mark.evaluate(icon => getComputedStyle(icon).filter), 'brightness(0)')
        assert.equal(await root.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(243, 242, 239)')
        assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#f3f2ef')
        if (windows) await page.waitForFunction(() => window.testCaptionLight === true)
        await page.reload()
        await toggle.waitFor()
        assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
        assert.equal(await root.getAttribute('data-theme'), 'light')
        if (windows) await page.waitForFunction(() => window.testCaptionLight === true)
        const right = await header.evaluate(element => element.getBoundingClientRect().right)
        const button = await toggle.boundingBox()
        assert.ok(button.x + button.width <= right - (windows ? 144 : 0))
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        const recent = page.getByRole('region', { name: '最近添加', exact: true })
        for (const [label, color] of [['NAS','rgb(38, 107, 96)'], ['无损','rgb(129, 85, 22)']]) {
          const badge = recent.getByText(label, { exact: true }).first()
          await badge.waitFor()
          assert.deepEqual(await badge.evaluate(element => {
            const css = getComputedStyle(element)
            return [css.color, css.backgroundColor, css.boxShadow.includes('inset')]
          }), [color, 'rgba(0, 0, 0, 0)', true])
        }
        await page.screenshot({ path: join(screenshots, `theme-header-${platform}-light.png`) })
        await network.waitFor()
        await page.waitForFunction(el => getComputedStyle(el).color === 'rgb(30, 30, 32)', await network.elementHandle())
        await network.click()
        const panel = page.locator('dialog.route-popover')
        await panel.waitFor()
        const currentMark = panel.locator('.connection-lines li[aria-current=true] .connection-mark')
        await currentMark.waitFor()
        assert.deepEqual(await currentMark.evaluate(el => [getComputedStyle(el).color, getComputedStyle(el).borderColor]),
          ['rgb(30, 30, 32)', 'rgb(30, 30, 32)'])
        await panel.getByRole('button', { name: '关闭', exact: true }).click()
        await toggle.click()
        assert.equal(await root.getAttribute('data-theme'), 'dark')

        await page.getByRole('link', { name: '搜索', exact: true }).click()
        await page.getByRole('heading', { name: '搜索', exact: true }).waitFor()
        await network.waitFor()
        assert.match((await network.textContent()).trim(), /^(内网|外网)连接$/)
        assert.equal(await network.locator('svg.lucide-network, svg.lucide-globe').count(), 0)
        const outage = header.getByRole('button', { name: '连接不可用', exact: true })
        assert.equal(await outage.isVisible(), false)
        const setAvailable = async available => {
          if (windows) await page.evaluate(value => window.testSetRouteAvailability(value), available)
          else {
            webAvailable = available
            await page.evaluate(() => window.dispatchEvent(new Event('focus')))
          }
        }
        await setAvailable(false)
        await outage.waitFor()
        assert.equal((await outage.textContent()).trim(), '连接不可用')
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
        await outage.click()
        await panel.waitFor()
        await setAvailable(true)
        await outage.waitFor({ state: 'hidden' })
        await panel.locator('[aria-current="true"]').waitFor()
        await panel.getByRole('button', { name: '关闭', exact: true }).click()
        await panel.waitFor({ state: 'hidden' })
        await page.waitForFunction(() => document.activeElement?.matches('.app-header .connection-badge'))
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})

test('online search separates preview from permanent download and shows retry states', { timeout: 65_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 840 } })
    await login(page)
    const library = await (await page.request.get(`${origin}/api/v1/library?limit=1`)).json()
    const local = library.tracks[0]
    const artist = { id: 'demo-artist', name: '示例艺人' }
    const collaborator = { id: 'demo-collaborator', name: '池袋西口' }
    const album = { id: 'demo-album', name: '示例专辑', artist }
    const online = {
      id: 'song', title: '在线示例曲目', artist: artist.name, album: album.name, artists: [artist, collaborator],
      albumRef: { id: album.id, name: album.name }, source: 'kw', durationMs: 60_000, downloadStatus: 'idle',
    }
    const exampleRows = [
      { ...online, id: 'ready', title: '待下载示例' },
      { ...online, id: 'queued', title: '排队示例' },
      { ...online, id: 'failed', title: '下载失败示例' },
    ]
    const exampleJobs = [
      { id: 'queued', source: 'kw', status: 'downloading', queued: true },
      { id: 'failed', source: 'kw', status: 'failed' },
    ]
    let job
    let submits = 0
    let finishDownloadSubmission
    const delayedDownload = new Promise(resolve => { finishDownloadSubmission = resolve })
    let releaseSearch
    const delayedSearch = new Promise(resolve => { releaseSearch = resolve })
    let localRequests = 0
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname === '/api/v1/library' && url.searchParams.get('query') === trackName) localRequests++
    })
    await page.route('**/api/v1/online/sources', (route) => route.fulfill({ json: { sources: [{ id: 'kw', name: '酷我音乐' }, { id: 'netease', name: '网易云音乐' }] } }))
    await page.route('**/api/v1/online/search?*', async (route) => {
      const params = new URL(route.request().url()).searchParams
      const page = Number(params.get('page'))
      const category = params.get('category')
      if (params.get('query') === trackName && params.get('source') === 'kw') await delayedSearch
      if (category === 'artists') return route.fulfill({ json: { items: [collaborator, artist], total: 42, page } })
      if (category === 'albums') return route.fulfill({ json: { items: [album], total: 1, page } })
      return route.fulfill({ json: { tracks: [online], total: 1, page } })
    })
    await page.route('**/api/v1/online/entity?*', route => {
      const params = new URL(route.request().url()).searchParams
      if (params.get('kind') === 'artists') return route.fulfill({ json: params.get('id') === collaborator.id
        ? { ...collaborator, albums: [] } : { ...artist, albums: [album] } })
      const selected = job?.status === 'downloaded' ? { ...online, localTrackId: local.id, localTrack: local } : online
      return route.fulfill({ json: { ...album, tracks: [exampleRows[0], exampleRows[1], selected, exampleRows[2]] } })
    })
    await page.route('**/api/v1/online/entity/artist-tracks?*', (route) => route.fulfill({
      json: { tracks: [online], albumTotal: 1, failedAlbums: 0, resolvedAlbums: 1 },
    }))
    let playbackCase = 'fallback'
    let resolveDelayedPlayback
    const delayedPlayback = new Promise(resolve => { resolveDelayedPlayback = resolve })
    const playbackAttempts = []
    await page.route('**/api/v1/online/audio?*', route => route.fulfill({ status: 200, contentType: 'text/html', body: 'invalid audio' }))
    await page.route('**/api/v1/online/preview', async route => {
      const { excludedQualities } = route.request().postDataJSON()
      playbackAttempts.push(excludedQualities)
      if (playbackCase === 'slow') {
        await delayedPlayback
        return route.fulfill({ json: { audioUrl: local.audioUrl } }).catch(() => {})
      }
      if (playbackCase === 'failure') return route.fulfill({ status: 422, json: { detail: '这首歌曲没有可用的试听音质' } })
      return route.fulfill({ json: excludedQualities.length
        ? { audioUrl: local.audioUrl, quality: 'wav' }
        : { audioUrl: '/api/v1/online/audio?quality=mp3', quality: 'mp3' } })
    })
    await page.route(url => url.pathname === '/api/v1/downloads', async (route) => {
      if (route.request().method() === 'GET') {
        await route.fulfill({ json: { downloads: job ? [...exampleJobs, job] : exampleJobs } })
      } else {
        submits += 1
        job = { id: online.id, source: online.source, status: submits === 1 ? 'failed' : 'downloading', queued: submits === 2 }
        if (submits === 2) await delayedDownload
        await route.fulfill({ json: job })
      }
    })
    await page.getByRole('link', { name: '搜索', exact: true }).click()
    await page.getByRole('heading', { name: '搜索', exact: true }).waitFor()
    await page.getByLabel('搜索关键词').fill(trackName)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const localGroup = page.getByRole('region', { name: 'NAS 资源', exact: true })
    const onlineGroup = page.getByRole('region', { name: '网络资源', exact: true })
    await localGroup.getByRole('button', { name: `播放 ${trackName}`, exact: true }).waitFor()
    await selectSearchScope(page, '网络资源')
    await onlineGroup.getByText('加载中', { exact: true }).waitFor()
    await page.locator('summary[aria-label="音乐源"]').click()
    await page.getByRole('group', { name: '音乐源' }).getByRole('button', { name: '酷我音乐', pressed: true }).waitFor()
    await page.getByRole('group', { name: '音乐源' }).getByRole('button', { name: '网易云音乐' }).click()
    await onlineGroup.getByRole('button', { name: '播放 在线示例曲目', exact: true }).waitFor()
    assert.equal(localRequests, 1)
    releaseSearch()
    await page.locator('summary[aria-label="音乐源"]').click()
    await page.getByRole('group', { name: '音乐源' }).getByRole('button', { name: '酷我音乐' }).click()
    await page.getByLabel('搜索关键词').fill('在线示例曲目')
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    const play = page.getByRole('button', { name: '播放 在线示例曲目', exact: true })
    const row = page.getByRole('listitem').filter({ has: play })
    await row.waitFor()
    await row.getByRole('button', { name: '收藏并下载', exact: true }).waitFor()
    const miniPlayer = page.getByRole('region', { name: '迷你播放器' })
    const heard = []
    await page.route(url => url.pathname === '/api/v1/history', route => {
      heard.push(route.request().postDataJSON())
      return route.fulfill({ status: 201, json: { id: heard.at(-1).id } })
    })
    const recorded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/history' && response.status() === 201)
    await play.click()
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.deepEqual(playbackAttempts, [[], ['mp3']])
    await recorded
    assert.equal(heard[0].source, online.source)
    assert.equal(heard[0].trackId, online.id)
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).click()
    await miniPlayer.getByRole('button', { name: '播放', exact: true }).click()
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.equal(heard.length, 1)
    playbackCase = 'slow'
    const rowHeight = (await row.boundingBox()).height
    const loadingCover = row.locator('.track-cover .cover-loading')
    const failureToast = page.locator('.toast-error').filter({ hasText: '播放失败' })
    const clickedAt = performance.now()
    await play.click()
    await miniPlayer.getByRole('status', { name: '加载中' }).waitFor()
    await loadingCover.waitFor()
    assert.equal((await row.boundingBox()).height, rowHeight)
    await page.screenshot({ path: join(screenshots, 'online-playback-loading.png') })
    await failureToast.waitFor({ timeout: 9_000 })
    assert.equal(heard.length, 1)
    const failedAfter = performance.now() - clickedAt
    assert.ok(failedAfter >= 7_900 && failedAfter < 9_000, `Expected 8-second timeout, observed ${failedAfter}ms`)
    resolveDelayedPlayback()
    assert.equal((await row.boundingBox()).height, rowHeight)
    assert.equal(await row.getByText('播放失败', { exact: true }).count(), 0)
    assert.equal(await failureToast.getByRole('button').count(), 0)
    await page.screenshot({ path: join(screenshots, 'online-playback-failure.png') })
    playbackCase = 'failure'
    await failureToast.waitFor({ state: 'hidden', timeout: 4_000 })
    await miniPlayer.getByRole('button', { name: '打开播放页' }).click()
    const fullPlayer = page.getByRole('region', { name: '正在播放', exact: true })
    await fullPlayer.waitFor()
    await miniPlayer.getByRole('button', { name: '播放', exact: true }).click()
    await failureToast.waitFor({ timeout: 2_000 })
    assert.equal(await fullPlayer.getByRole('button', { name: '重试', exact: true }).count(), 0)
    await page.getByRole('button', { name: '返回上一页' }).click()
    playbackCase = 'fallback'
    await miniPlayer.getByRole('button', { name: '播放', exact: true }).click()
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await page.locator('audio').evaluate(audio => audio.dispatchEvent(new Event('waiting')))
    await loadingCover.waitFor()
    await failureToast.waitFor({ timeout: 9_000 })
    await miniPlayer.getByRole('button', { name: '播放', exact: true }).click()
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.equal(submits, 0)
    await row.getByRole('link', { name: '池袋西口', exact: true }).click()
    await page.getByRole('heading', { name: '池袋西口', exact: true }).waitFor()
    assert.match(page.url(), /#\/online\/kw\/artists\/demo-collaborator/)
    await page.getByRole('button', { name: '返回上一页' }).click()
    await row.getByRole('link', { name: '示例专辑', exact: true }).click()
    await page.getByRole('heading', { name: '示例专辑', exact: true }).waitFor()
    await page.getByRole('button', { name: '返回上一页' }).click()
    await page.getByRole('region', { name: '网络资源' }).waitFor()
    assert.equal(await page.getByLabel('搜索关键词').inputValue(), '在线示例曲目')
    assert.match(await page.locator('summary[aria-label="音乐源"]').textContent(), /酷我音乐/)
    await row.getByRole('link', { name: '示例艺人', exact: true }).click()
    await page.getByRole('heading', { name: '示例艺人', exact: true }).waitFor()
    await page.getByRole('button', { name: '歌曲', pressed: true }).waitFor()
    await page.getByRole('region', { name: '网络资源' }).getByRole('button', { name: '播放 在线示例曲目', exact: true }).waitFor()
    await page.getByRole('button', { name: '专辑', exact: true }).click()
    await page.locator('.album-grid').getByRole('link', { name: '示例专辑', exact: true }).click()
    await page.getByRole('heading', { name: '示例专辑', exact: true }).waitFor()
    await play.waitFor()
    assert.equal(submits, 0)
    await page.getByRole('region', { name: '迷你播放器' }).getByRole('button', { name: '暂停', exact: true }).waitFor()
    const downloadControl = row.locator('.download-button')
    const downloadBounds = await downloadControl.boundingBox()
    await row.getByRole('button', { name: '下载至 NAS', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: '下载失败，可重试' }).waitFor()
    await row.getByRole('button', { name: '重试下载', exact: true }).click()
    const queuedButton = row.getByRole('button', { name: '等待下载', exact: true })
    await queuedButton.waitFor()
    assert.equal(await queuedButton.isDisabled(), true)
    assert.equal(await queuedButton.getAttribute('aria-busy'), 'true')
    await assertDownloadSpinner(queuedButton)
    assert.deepEqual(await downloadControl.boundingBox(), downloadBounds)
    const queued = page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/downloads' && response.request().method() === 'POST')
    finishDownloadSubmission()
    assert.equal((await (await queued).json()).queued, true)
    assert.equal(await page.getByText('下载任务已提交', { exact: true }).count(), 0)
    assert.equal(submits, 2)
    job = { ...job, queued: false }
    const downloading = row.getByRole('button', { name: '下载中', exact: true })
    await downloading.waitFor()
    assert.equal(await downloading.isDisabled(), true)
    await assertDownloadSpinner(downloading)
    assert.deepEqual(await downloadControl.boundingBox(), downloadBounds)
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await assertDownloadSpinner(downloading, false)
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const rowList = onlineGroup.locator('.track-list')
    await rowList.screenshot({ path: join(screenshots, 'song-row-download-ring-desktop.png'), scale: 'css', animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await play.waitFor()
    await rowList.screenshot({ path: join(screenshots, 'song-row-download-ring-mobile.png'), scale: 'css', animations: 'disabled' })
    await page.setViewportSize({ width: 1280, height: 840 })
    job = { ...job, status: 'downloaded', queued: false, trackId: local.id }
    await page.getByRole('status').filter({ hasText: '下载完成，已加入曲库' }).waitFor()
    await page.locator('.track-row').filter({ hasText: local.title }).getByText('NAS', { exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'desktop-search.png') })
    await page.getByRole('link', { name: '搜索', exact: true }).click()
    assert.equal(await searchKind(page, '歌曲').getAttribute('aria-pressed'), 'true')
    await searchKind(page, '歌手').click()
    const artistResults = page.locator('.artist-grid')
    await artistResults.getByRole('link', { name: '池袋西口', exact: true }).waitFor()
    await page.getByRole('button', { name: '下一页' }).click()
    await page.getByText('第 2 / 2 页').waitFor()
    await artistResults.getByRole('link', { name: '池袋西口', exact: true }).click()
    await page.getByRole('heading', { name: '池袋西口', exact: true }).waitFor()
    assert.match(page.url(), /#\/online\/kw\/artists\//)
    await page.getByRole('button', { name: '返回上一页' }).click()
    await page.getByText('第 2 / 2 页').waitFor()
    assert.equal(await searchKind(page, '歌手').getAttribute('aria-pressed'), 'true')
    await page.screenshot({ path: join(screenshots, 'online-artists.png') })
    await searchKind(page, '专辑').click()
    await page.locator('.album-grid').getByRole('link', { name: '示例专辑', exact: true }).waitFor()
    assert.equal(new URLSearchParams(page.url().split('?')[1]).has('page'), false)
    assert.equal(await page.getByLabel('搜索关键词').inputValue(), '在线示例曲目')
    await page.screenshot({ path: join(screenshots, 'online-albums.png') })

  } finally {
    await browser.close()
  }
})

async function checkLocalFirst(page, platform, screenshots) {
  const fixture = await (await page.request.get(`${origin}/api/v1/library?query=${encodeURIComponent(trackName)}`)).json()
  const track = fixture.tracks[0]
  const artist = track.artists[0]
  const source = { id: 'local-first-fixture', name: '测试音源' }
  const remote = { id: 'fixture-album', name: track.album, source: source.id, localEntity: track.albumRef }
  const titles = Array.from({ length: 12 }, (_, index) => `测试曲目 ${index + 1}`)
  titles[1] = trackName
  const nasPositions = [1, 4, 6, 10]
  const paths = {
    sources: '**/api/v1/online/sources',
    search: '**/api/v1/online/search?*',
    detail: '**/api/v1/online/entity?*',
    preview: '**/api/v1/online/preview',
    albumDownload: '**/api/v1/online/album-download',
  }
  const catalogRequests = []
  let attempts = 0
  let imported = false
  let fullyCollected = false
  let previews = 0
  function record(request) {
    const url = new URL(request.url())
    // Catalog queries include entity matches and artist track pagination. The
    // shell polls /favorites/online on every page, independent of navigation.
    if (/^\/api\/v1\/online\/(?:sources|search|entity)(?:\/|$)/.test(url.pathname)) {
      catalogRequests.push(request.method() + ' ' + url.pathname + url.search)
    }
  }
  page.on('request', record)
  await page.route(paths.sources, route => route.fulfill({ json: { sources: [source] } }))
  await page.route(paths.search, route => route.fulfill({ json: { items: [remote], page: 1, total: 1 } }))
  await page.route(paths.detail, route => {
    attempts++
    if (attempts === 1) return route.fulfill({ status: 503, json: { detail: 'SQMusic test timeout' } })
    const tracks = titles.map((title, index) => {
      const song = { id: `fixture-song-${index}`, title, artist: artist.name, album: track.album, source: source.id, durationMs: 900_000 }
      const localTrack = { ...track, id: index === 1 ? track.id : `fixture-nas-${index}`, title }
      return fullyCollected || nasPositions.includes(index) || (imported && index === 0)
        ? { ...song, localTrackId: localTrack.id, localTrack }
        : song
    })
    return route.fulfill({ json: { ...remote, tracks, localAlbum: { ...track.albumRef, trackCount: 1 } } })
  })
  await page.route(paths.albumDownload, route => {
    assert.deepEqual(route.request().postDataJSON(), { id: remote.id, source: source.id })
    return route.fulfill({ json: { downloads: [], queuedCount: 6, existingCount: 5, activeCount: 1 } })
  })
  await page.route(paths.preview, route => {
    previews++
    return route.fulfill({ json: { audioUrl: track.audioUrl, quality: 'wav' } })
  })
  const local = page.getByRole('region', { name: 'NAS 资源', exact: true })
  const online = page.getByRole('region', { name: '网络资源', exact: true })
  const albumHeading = page.getByRole('heading', { name: track.album, exact: true })
  const back = page.getByRole('button', { name: '返回上一页' })
  const android = platform === 'android-bridge'
  const localAlbum = page.locator('.local-album-page')
  const localArtist = page.locator('.local-artist-page')

  try {
    if (android) {
      await trackRow(page).locator('.track-title').waitFor()
      assert.equal(await trackRow(page).locator('.metadata-link').count(), 0)
      await page.getByRole('link', { name: '我的', exact: true }).click()
      await page.getByRole('link', { name: '曲库', exact: true }).click()
      await page.getByRole('button', { name: '专辑', exact: true }).click()
      await page.locator('.album-grid').getByRole('link', { name: track.album, exact: true }).click()
    } else {
      await trackRow(page).getByRole('link', { name: track.album, exact: true }).click()
    }
    await albumHeading.waitFor()
    await localAlbum.getByRole('button', { name: `播放 ${trackName}`, exact: true }).waitFor()
    assert.equal(await online.count(), 0)
    assert.deepEqual(catalogRequests, [])

    if (android) {
      await back.click()
      await page.getByRole('button', { name: '歌手', exact: true }).click()
      await page.locator('.artist-grid').getByRole('link', { name: artist.name, exact: true }).first().click()
    } else {
      await localAlbum.getByRole('link', { name: artist.name, exact: true }).first().click()
    }
    await page.getByRole('heading', { name: artist.name, exact: true }).waitFor()
    await localArtist.getByRole('region', { name: '本地专辑', exact: true }).getByRole('link', { name: track.album, exact: true }).waitFor()
    assert.deepEqual(catalogRequests, [])

    await page.getByRole('link', { name: '搜索', exact: true }).click()
    if (android) {
      await local.getByText('无结果', { exact: true }).waitFor()
      const touch = await page.context().newCDPSession(page)
      try {
        const swipe = async (start, end) => {
          const results = await page.locator('.search-results').boundingBox()
          const y = Math.round(results.y + 120)
          const point = x => [{ x, y }]
          await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(start) })
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point((start * 2 + end) / 3) })
          await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(end) })
          await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
        }
        await swipe(310, 90)
        await online.getByText('无结果', { exact: true }).waitFor()
        assert.equal(await searchScope(page, '网络资源').getAttribute('aria-selected'), 'true')
        await swipe(90, 310)
        await local.getByText('无结果', { exact: true }).waitFor()
        assert.equal(await searchScope(page, 'NAS 资源').getAttribute('aria-selected'), 'true')
      } finally {
        await touch.detach()
      }
    }
    await searchKind(page, '专辑').click()
    await selectSearchScope(page, '网络资源')
    await page.getByLabel('搜索关键词').fill(track.album)
    await page.getByRole('button', { name: '搜索', exact: true }).click()
    await online.getByRole('link', { name: track.album, exact: true }).waitFor()
    if (android) {
      await checkSearchToolbar(page)
      await page.screenshot({ path: join(screenshots, 'android-search-toolbar.png'), scale: 'css' })
    }
    assert.equal(await online.getByText('NAS 有收录', { exact: true }).count(), 0)
    const queriesBeforeLocalAlbum = catalogRequests.length
    await selectSearchScope(page, 'NAS 资源')
    await local.getByRole('region', { name: 'NAS 专辑' }).getByRole('link', { name: track.album, exact: true }).click()
    await albumHeading.waitFor()
    await localAlbum.getByRole('button', { name: `播放 ${trackName}`, exact: true }).waitFor()
    assert.deepEqual(catalogRequests.slice(queriesBeforeLocalAlbum), [])
    assert.equal(attempts, 0)
    assert.equal(await online.count(), 0)

    await back.click()
    await selectSearchScope(page, '网络资源')
    await online.getByRole('link', { name: track.album, exact: true }).click()
    await online.getByText('加载失败', { exact: true }).waitFor()
    await online.getByRole('button', { name: '重试', exact: true }).click()
    const rows = online.getByRole('listitem')
    await rows.last().waitFor()
    await page.getByRole('heading', { name: track.album, exact: true }).waitFor()
    assert.equal(await local.count(), 0)
    assert.deepEqual(await rows.locator('.track-title').allTextContents(), titles)
    assert.equal(await rows.locator('.nas-badge').count(), 4)
    assert.deepEqual(await rows.nth(1).locator('.track-quality > span').allTextContents(), ['NAS', '无损'])
    assert.equal(await rows.nth(1).locator('.track-row-size').textContent(), '0.9 MB')
    const albumDownload = page.getByRole('button', { name: '下载该专辑', exact: true })
    await albumDownload.waitFor()
    assert.equal(await albumDownload.isEnabled(), true)
    assert.equal(await online.getByText(/NAS 已收录/).count(), 0)
    assert.equal(await page.getByRole('link', { name: /查看 NAS 专辑/ }).count(), 0)
    assert.equal(await online.getByRole('button', { name: '只看 NAS', exact: true }).count(), 0)
    assert.equal(await rows.first().getByRole('button', { name: '下载至 NAS', exact: true }).count(), 1)
    await page.getByRole('button', { name: '切换为平铺', exact: true }).click()
    assert.equal(await online.locator('.track-card-grid .nas-badge').count(), 4)
    await page.getByRole('button', { name: '切换为列表', exact: true }).click()
    assert.deepEqual(await rows.locator('.track-title').allTextContents(), titles)
    assert.equal(await rows.nth(1).getByRole('button', { name: '下载至 NAS', exact: true }).count(), 0)
    await rows.nth(1).getByRole('button', { name: `${trackName}的音频详情`, exact: true }).click()
    const technical = page.getByRole('dialog', { name: `${trackName} · NAS 音频详情` })
    await technical.getByText('采样率', { exact: true }).waitFor()
    await technical.getByRole('button', { name: '关闭', exact: true }).click()

    await rows.nth(1).getByRole('button', { name: `播放 ${trackName}`, exact: true }).click()
    const miniPlayer = page.getByRole('region', { name: '迷你播放器' })
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.equal(previews, 0)
    await page.screenshot({ path: join(screenshots, `${platform}-mixed-album.png`), scale: 'css' })

    await rows.first().getByRole('button', { name: '播放 测试曲目 1', exact: true }).click()
    if (android) {
      await page.waitForFunction(() => window.testMyMusic.isBuffering())
      const loads = await page.evaluate(() => window.testMyMusic.queueLoads())
      await rows.first().getByRole('button', { name: '播放 测试曲目 1', exact: true }).tap()
      assert.equal(await page.evaluate(() => window.testMyMusic.queueLoads()), loads)
      assert.equal(await page.evaluate(() => window.testMyMusic.isBuffering()), true)
      await page.evaluate(() => window.testMyMusic.finishBuffering())
    }
    await miniPlayer.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.equal(previews, 1)
    imported = true
    await page.evaluate(() => window.dispatchEvent(new Event('mymusic:download')))
    await rows.first().getByText('NAS', { exact: true }).waitFor()
    assert.deepEqual(await rows.locator('.track-title').allTextContents(), titles)
    assert.equal(await rows.locator('.nas-badge').count(), 5)
    await albumDownload.click()
    await page.getByText('新加入 6 首 · NAS 已有 5 首 · 已在下载队列 1 首', { exact: true }).waitFor()
    fullyCollected = true
    await page.evaluate(() => window.dispatchEvent(new Event('mymusic:download')))
    const collected = page.getByRole('button', { name: '已全部收录', exact: true })
    await collected.waitFor()
    assert.equal(await collected.isDisabled(), true)
    assert.equal(await rows.locator('.nas-badge').count(), 12)

    const queriesBeforeLocalArtist = catalogRequests.length
    await miniPlayer.getByRole('button', { name: android ? '打开全屏播放器' : '打开播放页' }).click()
    const fullPlayer = page.getByRole(android ? 'dialog' : 'region', { name: '正在播放', exact: true })
    await fullPlayer.getByRole('link', { name: artist.name, exact: true }).click()
    await page.waitForURL('**/#/library/artists/**')
    await localArtist.getByRole('button', { name: `播放 ${trackName}`, exact: true }).waitFor()
    assert.deepEqual(catalogRequests.slice(queriesBeforeLocalArtist), [])
    assert.equal(await online.count(), 0)

    if (android) await page.evaluate(() => window.testMyMusic.back())
    else await back.click()
    await albumHeading.waitFor()
    await back.click()
    assert.equal(await page.getByLabel('搜索关键词').inputValue(), track.album)
    await page.getByRole('link', { name: '首页', exact: true }).click()
  } finally {
    page.off('request', record)
    for (const path of Object.values(paths)) await page.unroute(path)
  }
}

test('favorites preserve earliest artwork through sorting, pagination, and removal', { timeout: 30_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 880 }, colorScheme: 'dark' })
    await login(page)
    const { tracks: [track] } = await (await page.request.get(`${origin}/api/v1/library?limit=1`)).json()
    const artworkPath = index => `/api/v1/favorites-art-${index}.svg`
    const favorites = Array.from({ length: 251 }, (_, index) => ({
      ...track, id: `favorite-fixture-${index + 1}`, title: `收藏曲目 ${index + 1}`, favorite: true, artUrl: artworkPath(index + 1),
    }))
    let removed = false
    let coverRequests = 0
    let pagesRequested = 0
    await page.route('**/api/v1/favorites-art-*.svg', route => route.fulfill({ contentType: 'image/svg+xml', body:
      '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="48"><rect width="72" height="48" fill="#324b71"/><circle cx="36" cy="24" r="12" fill="#d1a553"/></svg>' }))
    await page.route('**/api/v1/favorites', route => route.fulfill({ json: { tracks: favorites, total: favorites.length } }))
    await page.route('**/api/v1/favorites/favorite-fixture-1', route => {
      assert.equal(route.request().method(), 'DELETE')
      assert.equal(removed, false)
      removed = true
      favorites.shift()
      return route.fulfill({ json: {} })
    })
    await page.route('**/api/v1/favorites?*', route => {
      pagesRequested++
      const params = new URL(route.request().url()).searchParams
      const offset = Number(params.get('offset'))
      const limit = Number(params.get('limit'))
      if (offset === 0 && limit === 1 && params.get('descending') === '0') coverRequests++
      const ordered = params.get('descending') === '1' ? [...favorites].reverse() : favorites
      return route.fulfill({ json: { tracks: ordered.slice(offset, offset + limit), total: favorites.length } })
    })
    await page.getByRole('link', { name: '收藏', exact: true }).click()
    await page.reload() // reload the collection context with the same mocked membership
    const cover = index => page.locator(`.collection-hero-cover img[src="${artworkPath(index)}"]`)
    await page.getByRole('button', { name: '播放全部 251', exact: true }).waitFor()
    await cover(1).waitFor()
    await assertFilledSquareCover(cover(1))
    assert.ok(coverRequests >= 1)
    const list = page.getByRole('list', { name: '歌曲列表', exact: true })
    const first = list.locator('.collection-track').first()
    const numbers = () => list.locator('.collection-track-number > span').allTextContents()
    assert.deepEqual((await numbers()).slice(0, 3), ['1', '2', '3'])
    assert.equal((await numbers()).at(-1), '60')
    await assertColumnOrder(first, ['.collection-track-number > span', '.collection-track-title'])
    assert.equal(await first.locator('.collection-track-title').textContent(), '收藏曲目 251')
    await page.screenshot({ path: join(screenshots, 'favorites-newest-first.png') })
    await first.getByRole('button', { name: '收藏曲目 251 更多操作', exact: true }).click()
    const rowMenu = page.getByRole('menu', { name: '收藏曲目 251 更多操作' })
    assert.deepEqual(await menuItemTexts(rowMenu), songActions)
    await page.keyboard.press('Escape')
    await rowMenu.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: '下一页', exact: true }).click()
    await first.getByRole('button', { name: '播放 收藏曲目 191', exact: true }).waitFor()
    await cover(1).waitFor()
    assert.equal(await first.locator('.collection-track-number > span').textContent(), '61')
    await page.setViewportSize({ width: 320, height: 790 })
    assert.equal(await page.getByRole('button', { name: '切换为平铺', exact: true }).count(), 0)
    assert.equal(await first.locator('.collection-track-number > span').textContent(), '61')
    // The narrow row centers its number against the two-line title and artist block.
    await assertColumnOrder(first, ['.collection-track-number > span', '.collection-track-main'])
    await assertNumberSpacing(first)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await assertColumnOrder(first, ['.collection-track-duration', '.collection-track-size', '.collection-menu-trigger'])
    await first.getByRole('button', { name: '收藏曲目 191 更多操作', exact: true }).click()
    assert.deepEqual(await menuItemTexts(page.getByRole('menu', { name: '收藏曲目 191 更多操作' })), songActions)
    await page.keyboard.press('Escape')
    assert.ok(pagesRequested >= 2)
    const header = page.locator('.collection-hero--favorites')
    assert.equal(await header.getByRole('button').count(), 2)
    assert.equal(await header.locator('.collection-menu-trigger').count(), 0)
    const sort = header.getByRole('button', { name: '收藏时间，当前倒序，切换为正序' })
    await sort.locator('svg').waitFor()
    assert.equal(await sort.innerText(), '倒序')
    await sort.click()
    await header.getByRole('button', { name: '收藏时间，当前正序，切换为倒序' }).waitFor()
    await first.getByRole('button', { name: '播放 收藏曲目 1', exact: true }).waitFor()
    assert.deepEqual((await numbers()).slice(0, 3), ['251', '250', '249'])
    await assertNumberSpacing(first)
    await cover(1).waitFor()
    await first.getByRole('button', { name: '取消收藏', exact: true }).click()
    await first.getByRole('button', { name: '播放 收藏曲目 2', exact: true }).waitFor()
    await cover(2).waitFor()
    await assertFilledSquareCover(cover(2))
    await page.getByRole('button', { name: '播放全部 250', exact: true }).waitFor()
    assert.deepEqual((await numbers()).slice(0, 3), ['250', '249', '248'])
    await header.locator('.catalog-sort-button').click()
    await first.getByRole('button', { name: '播放 收藏曲目 251', exact: true }).waitFor()
    assert.deepEqual((await numbers()).slice(0, 3), ['1', '2', '3'])
    assert.equal(removed, true)
    assert.ok(coverRequests >= 2)
  } finally { await browser.close() }
})

test('NAS and network detail entry points stay separate and preserve album order', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 880 }, colorScheme: 'dark' })
    await login(page)
    await checkLocalFirst(page, 'web', screenshots)
  } finally { await browser.close() }
})

test('local artist collection starts with five songs, expands NAS only, and keeps local albums below', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1360, height: 880 }, colorScheme: 'dark' })
    await login(page)
    const seed = await (await page.request.get(`${origin}/api/v1/library?query=${encodeURIComponent(trackName)}`)).json()
    const track = seed.tracks[0]
    const artist = track.artists[0]
    const songs = Array.from({ length: 7 }, (_, index) => ({ ...track, id: `artist-collection-${index + 1}`, title: `NAS 曲目 ${index + 1}` }))
    const titles = songs.map(song => song.title)
    const online = []
    page.on('request', request => {
      if (/\/api\/v1\/online\/(?:sources|search|entity)/.test(request.url())) online.push(request.url())
    })
    await page.route(`**/api/v1/library/artists/${artist.id}/tracks?*`, route => {
      const params = new URL(route.request().url()).searchParams
      const offset = Number(params.get('offset'))
      const limit = Number(params.get('limit'))
      return route.fulfill({ json: { tracks: songs.slice(offset, offset + limit), total: songs.length } })
    })
    await page.goto(`${origin}/#/library/artists/${artist.id}`)
    const collection = page.locator('.local-artist-page')
    await collection.getByRole('heading', { name: artist.name, exact: true }).waitFor()
    const rows = collection.locator('.collection-track-title')
    const toggle = collection.getByRole('button', { name: '查看全部 7 首歌曲', exact: true })
    const album = collection.getByRole('region', { name: '本地专辑' }).getByRole('link', { name: track.album, exact: true })
    await toggle.waitFor()
    await album.waitFor()
    assert.deepEqual(await rows.allTextContents(), titles.slice(0, 5))
    assert.equal(await toggle.getAttribute('aria-expanded'), 'false')
    assert.equal(await collection.getByRole('link', { name: /网络|在线/ }).count(), 0)
    const lastTrack = await rows.last().boundingBox()
    assert.ok((await album.boundingBox()).y >= lastTrack.y + lastTrack.height)
    await page.screenshot({ path: join(screenshots, 'collection-artist-desktop.png') })
    await toggle.click()
    const collapse = collection.getByRole('button', { name: '收起歌曲', exact: true })
    await collapse.waitFor()
    await collection.getByRole('button', { name: '播放 NAS 曲目 7', exact: true }).waitFor()
    assert.equal(await collapse.getAttribute('aria-expanded'), 'true')
    assert.deepEqual(await rows.allTextContents(), titles)
    await album.waitFor()
    await page.setViewportSize({ width: 390, height: 808 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await collapse.click()
    await toggle.waitFor()
    assert.deepEqual(await rows.allTextContents(), titles.slice(0, 5))
    await page.screenshot({ path: join(screenshots, 'collection-artist-mobile.png'), scale: 'css' })
    assert.deepEqual(online, [])
  } finally { await browser.close() }
})

async function installAndroidBridge(page) {
  await page.addInitScript(() => {
    const gigabyte = 1024 ** 3
    let revision = 1
    let active = 'lan'
    let externalAvailable = false
    let reportedNetwork
    let usage = 0.5 * gigabyte
    let limit = 2
    let clears = 0
    const offlineTracks = new Map()
    const offlineSaves = []
    const offlineRemovals = []
    let sequence = 0
    let loads = 0
    let jumps = 0
    let holdLocalPlayback = false
    let lastSeek
    let playback = { index: -1, playing: false, positionMs: 0, durationMs: 0, mode: 'sequential', volume: 1, ended: false }
    const callbacks = new Map()
    const emit = (event, payload) => {
      for (const listener of callbacks.values()) if (listener.event === event) listener.callback(payload)
    }
    window.androidBridge = {}
    window.testMyMusic = {
      setNetwork: (lan, wan) => { lanAvailable = lan; externalAvailable = wan; active = lan ? 'lan' : 'wan'; revision++ },
      reportedNetwork: () => reportedNetwork,

      clearCount: () => clears,
      offlineSaves: () => offlineSaves,
      offlineRemovals: () => offlineRemovals,
      queueLoads: () => loads,
      queueJumps: () => jumps,
      holdNextLocalPlayback: () => { holdLocalPlayback = true },
      failBuffering: () => {
        playback = { ...playback, buffering: false, playing: false, playWhenReady: false, error: 'fixture failure' }
        emit('playbackState', playback)
      },
      clearPlayback: () => {
        playback = { index: -1, playing: false, positionMs: 0, durationMs: 0, mode: 'sequential', volume: 1, ended: false }
        emit('playbackState', playback)
      },
      lastSeek: () => lastSeek,
      setPausedAt: positionMs => {
        playback = { ...playback, positionMs, playing: false, playWhenReady: false }
        emit('playbackState', playback)
      },
      position: () => playback.positionMs,
      back: () => emit('navigateBack'),
      isBuffering: () => playback.buffering === true,
      finishBuffering: () => {
        playback = { ...playback, buffering: false, playing: true }
        emit('playbackState', playback)
      },
    }
    let lanAvailable = true
    const connection = () => ({
      active, revision, status: lanAvailable || externalAvailable ? active : 'unavailable',
      routes: {
        lan: { url: 'http://192.168.50.20:38222/', status: lanAvailable ? 'reachable' : 'unavailable', ...(lanAvailable ? { latencyMs: 4 } : {}) },
        wan: { url: 'https://music.example.com:8443/', status: externalAvailable ? 'reachable' : 'unavailable', ...(externalAvailable ? { latencyMs: 52 } : {}) },
      },
    })
    const methods = ['request', 'readAsset', 'getSessionState', 'getConnectionState', 'setAppearance',
      'getPlaybackState', 'playQueue', 'control', 'getAppVersion', 'installUpdate', 'listOffline', 'saveOffline', 'removeOffline', 'setOfflineLimit', 'clearOffline', 'removeListener']
    window.Capacitor = {
      PluginHeaders: [{ name: 'MyMusicNative', methods: [
        ...methods.map(name => ({ name, rtype: 'promise' })),
        { name: 'addListener', rtype: 'callback' },
      ] }],
      nativeCallback(_plugin, _method, options, callback) {
        const id = String(++sequence)
        callbacks.set(id, { event: options.eventName, callback })
        return Promise.resolve(id)
      },
      async nativePromise(_plugin, method, options = {}) {
        switch (method) {
          case 'removeListener': callbacks.delete(options.callbackId); return
          case 'getSessionState': return { hasSession: true }
          case 'getConnectionState': {
            const current = connection()
            reportedNetwork = current.status
            return current
          }
          case 'setAppearance': window.testMyMusic.lightBars = options.light; return
          case 'getAppVersion': return { versionCode: 6, versionName: '1.6.0' }
          case 'installUpdate': window.testMyMusic.installer = options; return
          case 'getPlaybackState': return playback
          case 'control':
            if (options.action === 'jump') jumps++
            if (options.action === 'seek') {
              lastSeek = options.positionMs
              playback = { ...playback, positionMs: options.positionMs }
              emit('playbackState', playback)
            }
            return
          case 'playQueue': {
            loads++
            const track = options.items[options.startIndex]
            const buffering = track.source === 'online' || holdLocalPlayback
            holdLocalPlayback = false
            playback = { ...playback, index: options.startIndex, trackId: track.id, streamPath: track.streamPath,
              buffering, playing: !buffering, playWhenReady: true, positionMs: 0, durationMs: 60_000, mode: options.mode, error: undefined }
            emit('playbackState', playback)
            return
          }
          case 'listOffline': return { tracks: [...offlineTracks.values()], usedBytes: usage, limitBytes: limit * gigabyte, limitGb: limit, playingOffline: false }
          case 'saveOffline': {
            offlineSaves.push(options)
            const id = options.trackId
            if (offlineTracks.has(id)) return { status: 'saved' }
            const response = await fetch('/api/v1/tracks/' + encodeURIComponent(id))
            if (!response.ok) throw Error('Fixture track unavailable')
            const track = await response.json()
            offlineTracks.set(id, { id, title: track.title, artist: track.artist, source: 'local', streamPath: track.audioUrl,
              mediaRevision: track.mediaRevision, sizeBytes: track.size, durationMs: track.durationMs, format: track.format, lossless: track.lossless })
            usage += track.size
            emit('offlineChanged')
            return { status: 'saved' }
          }
          case 'setOfflineLimit': limit = options.gigabytes; emit('offlineChanged'); return
          case 'removeOffline': {
            offlineRemovals.push(options)
            usage -= offlineTracks.get(options.trackId)?.sizeBytes ?? 0
            offlineTracks.delete(options.trackId)
            emit('offlineChanged')
            return
          }
          case 'clearOffline': clears++; offlineTracks.clear(); usage = 0; emit('offlineChanged'); return
          case 'readAsset': throw new Error('Artwork omitted from Android bridge fixture')
          case 'request': {
            const response = await fetch(options.path, {
              method: options.method,
              headers: options.body === undefined ? {} : { 'Content-Type': 'application/json' },
              body: options.body === undefined ? undefined : JSON.stringify(options.body),
            })
            return { status: response.status, data: await response.json().catch(() => null) }
          }
        }
      },
    }
  })
}

test('Android favorites scroll across thousands of tracks, restore position and keep numbers clear', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ ...devices['Pixel 7'], viewport: { width: 390, height: 844 } })
    page.setDefaultTimeout(6000)
    await installAndroidBridge(page)
    let total = 3526
    const requests = []
    let interrupt = true
    await page.route(url => url.pathname === '/api/v1/favorites', route => {
      const params = new URL(route.request().url()).searchParams
      const offset = Number(params.get('offset'))
      const limit = Number(params.get('limit') || 250)
      if (offset && interrupt) {
        interrupt = false
        return route.fulfill({ status: 503, json: { detail: '收藏暂时无法载入' } })
      }
      requests.push({ offset, limit })
      const tracks = Array.from({ length: Math.min(total - offset, limit) }, (_, i) => {
        const number = params.get('descending') === '0' ? total - offset - i : offset + i + 1
        return { id: 'saved-' + number, title: number + ' 海边的回忆与很长的歌曲名称', artist: '合成歌手',
          nas: true, lossless: true, favorite: true, size: 32_000_000, durationMs: 228_000 }
      })
      return route.fulfill({ json: { tracks, total } })
    })
    await login(page)
    await page.getByRole('link', { name: '收藏', exact: true }).tap()
    const content = page.locator('.content-wrap')
    const saved = number => page.locator(`.collection-track[value="${number}"]`)
    await saved(35).waitFor()
    await assertNumberSpacing(saved(35))
    assert.equal(await page.getByRole('button', { name: '下一页', exact: true }).count(), 0)
    const height = (await saved(1).boundingBox()).height
    await content.evaluate((el, top) => { el.scrollTop = top }, height * 999)
    const retry = page.getByRole('button', { name: '重试', exact: true })
    await retry.waitFor()
    assert.ok(await retry.evaluate(el => el.getBoundingClientRect().top >= 0))
    await retry.tap()
    await saved(1000).waitFor()
    await page.setViewportSize({ width: 320, height: 750 })
    await assertNumberSpacing(saved(999))
    await assertNumberSpacing(saved(1000))
    const left = async number => (await saved(number).locator('.collection-track-title').boundingBox()).x
    assert.equal(await left(999), await left(1000))
    assert.equal(await saved(1000).getAttribute('aria-setsize'), String(total))
    assert.equal(await saved(1000).getAttribute('aria-posinset'), '1000')
    assert.ok(await page.locator('.collection-track').count() <= 250)
    assert.ok(requests.some(({ offset, limit }) => offset > 0 && offset < 1000 && offset + limit >= 1000))
    await page.screenshot({ path: join(screenshots, 'android-favorites-1000.png'), scale: 'css' })
    const top = await content.evaluate(el => el.scrollTop)
    await page.getByRole('link', { name: '搜索', exact: true }).tap()
    await page.getByRole('heading', { name: '搜索', exact: true }).waitFor()
    await page.evaluate(() => window.testMyMusic.back())
    await saved(1000).waitFor()
    assert.ok(Math.abs(await content.evaluate(el => el.scrollTop) - top) <= 1)
    await content.evaluate(el => { el.scrollTop = el.scrollHeight })
    await saved(total).waitFor()
    await assertNumberSpacing(saved(total))
    const last = await saved(total).boundingBox()
    assert.ok(last.y > 0 && last.y + last.height <= (await page.locator('.bottom-shell').boundingBox()).y + 1)
    await content.evaluate(el => { el.scrollTop = 0 })
    await saved(1).waitFor()
    await page.locator('.catalog-sort-button').tap()
    await saved(total).waitFor()
    assert.equal(await saved(total).getAttribute('aria-posinset'), '1')
    assert.match(await saved(total).locator('.collection-track-title').textContent(), /^3526 /)
    assert.equal(await saved(total - 1).getAttribute('aria-posinset'), '2')
    total = 44000
    await page.evaluate(() => window.dispatchEvent(new Event('mymusic:favorites')))
    await saved(total).waitFor()
    await assertNumberSpacing(saved(total))
    assert.equal(await saved(total).locator('.collection-track-number').textContent(), '44000')
  } finally { await browser.close() }
})

test('Android bridge UI follows automatic routing and downloads into the existing device cache', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ ...devices['Pixel 7'], colorScheme: 'dark' })
    let releaseResponse = { status: 404, json: { detail: 'Android 安装包尚未发布' } }
    await page.route('**/download/version.json', route => route.fulfill(releaseResponse))
    await installAndroidBridge(page)
    await login(page)
    const bottom = page.getByRole('navigation', { name: '底部导航' })
    assert.deepEqual(await bottom.getByRole('link').allTextContents(), ['首页', '搜索', '收藏', '歌单', '我的'])
    const mini = page.getByRole('region', { name: '迷你播放器' })
    const simulateNetwork = (lan, wan) => page.evaluate(([lan, wan]) => {
      window.testMyMusic.setNetwork(lan, wan)
      document.dispatchEvent(new Event('visibilitychange'))
    }, [lan, wan])
    assert.equal(await mini.count(), 0)
    const initialNav = await bottom.boundingBox()
    const footerGap = () => page.locator('.android-layout').evaluate(layout => {
      const content = layout.querySelector('.content-wrap').getBoundingClientRect()
      const footer = layout.querySelector('.bottom-shell').getBoundingClientRect()
      return Math.abs(content.bottom - footer.top)
    })
    assert.ok(await footerGap() <= 3)
    await page.locator('.home-page-android .home-ambience').waitFor()
    const homeStats = page.locator('.home-page-android .home-library-stats')
    const counts = await (await page.request.get(`${origin}/api/v1/library/stats`)).json()
    assert.match(await homeStats.innerText(), new RegExp(`${counts.total}\\s*首歌曲`))
    assert.match(await homeStats.innerText(), new RegExp(`${counts.albumCount}\\s*张专辑`))
    const themeToggle = page.locator('.app-header').getByRole('button', { name: '柔白主题', exact: true })
    const contrast = (first, second) => {
      const luminance = hex => {
        const values = hex.trim().slice(1).match(/../g).map(pair => parseInt(pair, 16) / 255)
        return values.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
          .reduce((sum, value, i) => sum + value * [.2126, .7152, .0722][i], 0)
      }
      const l = [luminance(first), luminance(second)].sort((a, b) => b - a)
      return (l[0] + .05) / (l[1] + .05)
    }
    async function checkTheme(expected) {
      assert.equal(await page.locator('html').getAttribute('data-android-theme'), expected)
      assert.equal(await themeToggle.getAttribute('aria-pressed'), String(expected === 'light'))
      assert.ok(await themeToggle.evaluate(button => button.previousElementSibling?.matches('.connection-badge')))
      const headerActions = await page.locator('.app-header :is(.connection-badge, .theme-toggle)').evaluateAll(buttons => buttons.map(button => {
        const css = getComputedStyle(button)
        const bounds = button.getBoundingClientRect()
        return [css.borderTopWidth, css.backgroundColor, bounds.width, bounds.height]
      }))
      const [networkControl, themeControl] = headerActions
      assert.deepEqual(networkControl.slice(0, 2), ['0px', 'rgba(0, 0, 0, 0)'])
      assert.ok(networkControl[2] >= 44)
      assert.equal(networkControl[3], 44)
      assert.deepEqual(themeControl, ['0px', 'rgba(0, 0, 0, 0)', 44, 44])
      const styles = await page.evaluate(() => {
        const css = getComputedStyle(document.documentElement)
        return Object.fromEntries(['--background', '--text', '--muted', '--panel', '--accent-fill', '--accent-text', '--control-line']
          .map(key => [key, css.getPropertyValue(key).trim()]))
      })
      assert.ok(contrast(styles['--text'], styles['--background']) >= 4.5)
      assert.ok(contrast(styles['--muted'], styles['--panel']) >= 4.5)
      assert.ok(contrast(styles['--accent-fill'], styles['--accent-text']) >= 4.5)
      assert.ok(contrast(styles['--control-line'], styles['--panel']) >= 3)
      assert.equal(await page.locator('.mobile-mark img').evaluate(logo => getComputedStyle(logo).filter), expected === 'light' ? 'brightness(0)' : 'none')
      const recent = page.getByRole('region', { name: '最近添加', exact: true })
      const badgeColors = expected === 'light'
        ? [['NAS', 'rgb(38, 107, 96)'], ['无损', 'rgb(129, 85, 22)']]
        : [['NAS', 'rgb(130, 214, 201)'], ['无损', 'rgb(237, 196, 113)']]
      for (const [label, color] of badgeColors) {
        const badge = recent.getByText(label, { exact: true }).first()
        await badge.waitFor()
        assert.equal(await badge.evaluate(element => getComputedStyle(element).color), color)
        if (expected === 'light') {
          const css = await badge.evaluate(element => {
            const style = getComputedStyle(element)
            return [style.backgroundColor, style.boxShadow]
          })
          assert.equal(css[0], 'rgba(0, 0, 0, 0)')
          assert.match(css[1], /inset.*1px|1px.*inset/)
        }
      }
      const row = recent.locator('.track-row').filter({ has: trackButton(page) }).first()
      const favorite = row.getByRole('button', { name: '收藏', exact: true })
      const marked = row.getByRole('button', { name: '取消收藏', exact: true })
      const mutate = async (button, method, message) => {
        const [response] = await Promise.all([
          page.waitForResponse(response => /\/api\/v1\/favorites\/[^/?]+$/.test(response.url()) &&
            response.request().method() === method, { timeout: 5000 }),
          button.click(),
        ])
        assert.ok(response.ok())
        await response.finished()
        await page.getByRole('status').filter({ hasText: message }).waitFor({ timeout: 5000 })
      }
      await row.getByRole('button', { name: /^(取消)?收藏$/ }).waitFor()
      const wasMarked = await marked.isVisible()
      if (wasMarked) await mutate(marked, 'DELETE', '已取消收藏')
      await favorite.waitFor()
      assert.equal(await favorite.locator('svg').evaluate(icon => getComputedStyle(icon).fill), 'none')
      await mutate(favorite, 'PUT', '已收藏')
      await marked.waitFor()
      assert.equal(await marked.getAttribute('aria-pressed'), 'true')
      // The button changes class before the press color transition finishes and
      // the recent feed may replace the row after the mutation response.
      await page.waitForFunction(title => {
        const row = [...document.querySelectorAll('[aria-label="最近添加"] .track-row')]
          .find(item => item.querySelector('.track-title')?.textContent === title)
        const heart = row?.querySelector('button[aria-label="取消收藏"][aria-pressed="true"] svg')
        return heart && getComputedStyle(heart).fill === 'rgb(255, 0, 100)'
      }, trackName, { timeout: 4000 })
      await page.screenshot({ path: join(screenshots, `android-semantic-colors-${expected}.png`), scale: 'css' })
      if (!wasMarked) {
        await mutate(marked, 'DELETE', '已取消收藏')
        await marked.waitFor({ state: 'detached' })
      }
    }
    await checkTheme('dark')
    await themeToggle.click()
    await checkTheme('light')
    await page.waitForFunction(() => window.testMyMusic.lightBars === true)
    await page.reload()
    await themeToggle.waitFor()
    await checkTheme('light')
    await themeToggle.click()
    await checkTheme('dark')
    await page.waitForFunction(() => window.testMyMusic.lightBars === false)
    await page.locator('.app-header .connection-badge').focus()
    await page.keyboard.press('Tab')
    assert.ok(await themeToggle.evaluate(button => button.matches(':focus-visible') && getComputedStyle(button).outlineStyle === 'solid'))
    await themeToggle.blur()
    assert.match(await page.locator('meta[name="viewport"]').getAttribute('content'), /maximum-scale=1\.0, user-scalable=no/)
    const mobileWeb = await browser.newPage({ ...devices['Pixel 7'] })
    await mobileWeb.goto(origin)
    await mobileWeb.getByLabel('用户名', { exact: true }).waitFor()
    assert.doesNotMatch(await mobileWeb.locator('meta[name="viewport"]').getAttribute('content'), /user-scalable|maximum-scale/)
    assert.equal(await mobileWeb.locator('html').getAttribute('data-android-theme'), null)
    await mobileWeb.close()
    const welcome = page.getByRole('link', { name: `打开 ${username} 的个人资料`, exact: true })
    await welcome.locator('.cover-placeholder').waitFor()
    await page.screenshot({ path: join(screenshots, 'home-welcome-android-bridge.png'), scale: 'css' })
    const firstHomeTrack = trackRow(page).getByRole('button', { name: `播放 ${trackName}`, exact: true })
    await page.evaluate(() => window.testMyMusic.holdNextLocalPlayback())
    await firstHomeTrack.tap()
    await page.waitForFunction(() => window.testMyMusic.isBuffering())
    assert.equal(await mini.count(), 0)
    await page.evaluate(() => window.testMyMusic.failBuffering())
    await page.getByText('这首歌曲暂时无法播放', { exact: true }).waitFor()
    assert.equal(await mini.count(), 0)
    await page.evaluate(() => window.testMyMusic.holdNextLocalPlayback())
    await firstHomeTrack.tap()
    await page.waitForFunction(() => window.testMyMusic.isBuffering())
    assert.equal(await mini.count(), 0)
    await page.evaluate(() => window.testMyMusic.finishBuffering())
    await mini.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await checkPlayingBars(trackRow(page), true)
    const compactSeek = mini.getByRole('slider', { name: '播放进度', exact: true })
    await compactSeek.fill('24000')
    await page.waitForFunction(() => window.testMyMusic.lastSeek() === 24000)
    assert.equal(await compactSeek.inputValue(), '24000')
    const progressRect = await compactSeek.boundingBox()
    const dockRect = await mini.boundingBox()
    await assertFullHeightArtwork(mini)
    assert.ok(progressRect && dockRect && progressRect.y <= dockRect.y + 3
      && progressRect.y + progressRect.height >= dockRect.y && progressRect.width >= initialNav.width - 2)
    assert.deepEqual(await bottom.boundingBox(), initialNav)
    assert.ok(await footerGap() <= 3)
    await page.screenshot({ path: join(screenshots, 'android-home-playing-progress.png'), scale: 'css' })
    const expand = mini.getByRole('button', { name: '打开全屏播放器', exact: true })
    await expand.tap()
    const homePlayer = page.getByRole('dialog', { name: '正在播放', exact: true })
    await homePlayer.waitFor()
    // Expose the inert footer to hit testing so this also detects visual
    // occlusion by a footer that already blocks pointer interaction.
    await page.waitForFunction(() => {
      const button = document.querySelector('.playing-page[aria-modal="true"] .player-controls .play-button')
      const footer = document.querySelector('.bottom-shell')
      if (!button || !footer?.inert) return false
      const { x, y, width, height } = button.getBoundingClientRect()
      try {
        footer.inert = false
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2))
      } finally {
        footer.inert = true
      }
    })
    assert.equal(await homePlayer.getByRole('slider', { name: '播放进度' }).inputValue(), '24000')
    await page.screenshot({ path: join(screenshots, 'android-home-expanded-unobstructed.png'), scale: 'css' })
    const playerLan = homePlayer.getByRole('button', { name: '内网 · 已连接', exact: true })
    await playerLan.waitFor()
    assert.equal((await playerLan.textContent()).trim(), '内网连接')
    await simulateNetwork(false, false)
    const playerOutage = homePlayer.getByRole('button', { name: '连接不可用', exact: true })
    await playerOutage.waitFor()
    assert.equal((await playerOutage.textContent()).trim(), '连接不可用')
    await playerOutage.tap()
    const playerConnection = page.getByRole('dialog', { name: '连接状态', exact: true })
    await playerConnection.getByRole('img', { name: '内网 · 不可用', exact: true }).waitFor()
    await page.evaluate(() => window.testMyMusic.setNetwork(true, false))
    await playerConnection.getByRole('button', { name: '重新检测', exact: true }).tap()
    await playerOutage.waitFor({ state: 'hidden' })
    await playerLan.waitFor()
    await playerConnection.getByRole('img', { name: '内网 · 已连接', exact: true }).waitFor()
    await playerConnection.getByRole('button', { name: '关闭', exact: true }).tap()
    await playerConnection.waitFor({ state: 'hidden' })
    assert.equal(await homePlayer.getByRole('slider', { name: '播放进度' }).inputValue(), '24000')
    await page.evaluate(() => window.testMyMusic.back())
    await homePlayer.waitFor({ state: 'hidden' })
    await expand.waitFor()
    assert.equal(await compactSeek.inputValue(), '24000')
    assert.deepEqual(await bottom.boundingBox(), initialNav)
    await page.evaluate(() => window.testMyMusic.setPausedAt(24_000))
    await mini.getByRole('button', { name: '播放', exact: true }).waitFor()
    await page.evaluate(() => window.testMyMusic.clearPlayback())
    await mini.waitFor({ state: 'detached' })
    assert.ok(await footerGap() <= 3)
    await checkLocalFirst(page, 'android-bridge', screenshots)
    await page.route(url => url.pathname === '/api/v1/library/recent' && Number(url.searchParams.get('limit')) > 10, async route => {
      const response = await route.fetch()
      const { tracks } = await response.json()
      const extra = Array.from({ length: 20 - tracks.length }, (_, i) => ({
        ...tracks[i % tracks.length], id: 'queue-' + i, title: '队列曲目 ' + (i + 1),
      }))
      return route.fulfill({ json: { tracks: [...tracks, ...extra], total: 20 } })
    })
    await page.getByRole('region', { name: '最近添加', exact: true }).getByRole('link', { name: /查看全部/ }).click()
    await page.waitForURL(`${origin}/#/recent`)
    await page.getByRole('heading', { name: '最近添加', exact: true, level: 1 }).waitFor()
    const recentTrack = page.locator('.track-row').filter({ has: trackButton(page) }).getByRole('button', { name: `播放 ${trackName}`, exact: true })
    await recentTrack.click()
    await mini.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.equal(await mini.getByRole('button', { name: '播放队列', exact: true }).count(), 0)
    const miniControls = await mini.locator('.bar-compact button').evaluateAll(buttons => buttons.map(button => {
      const box = button.getBoundingClientRect()
      return { label: button.getAttribute('aria-label'), x: box.x, width: box.width, height: box.height }
    }))
    assert.deepEqual(miniControls.map(button => button.label), ['上一首', '暂停', '下一首'])
    assert.ok(miniControls.every(button => button.width >= 44 && button.height >= 44))
    assert.ok(miniControls.slice(1).every((button, index) => button.x - miniControls[index].x - miniControls[index].width >= 8))
    const loads = await page.evaluate(() => window.testMyMusic.queueLoads())
    await page.evaluate(() => window.testMyMusic.setPausedAt(17_000))
    await recentTrack.tap()
    await mini.getByRole('button', { name: '播放', exact: true }).waitFor()
    assert.equal(await page.evaluate(() => window.testMyMusic.queueLoads()), loads)
    assert.equal(await page.evaluate(() => window.testMyMusic.position()), 17_000)
    await page.getByRole('button', { name: '打开全屏播放器' }).click()
    const player = page.getByRole('dialog', { name: '正在播放' })
    await lyricPreview(player).waitFor()
    await page.screenshot({ path: join(screenshots, 'android-cover.png'), scale: 'css' })
    await lyricPreview(player).tap()
    await player.getByRole('button', { name: '潮汐慢慢退去', exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'android-lyrics.png') })
    await player.getByRole('button', { name: '播放队列', exact: true }).click()
    const queue = player.getByRole('region', { name: '播放队列' })
    await queue.waitFor()
    await checkQueueHeader(page, queue)
    assert.equal(await queue.getByRole('listitem').count(), 20)
    await queue.getByRole('button', { name: `播放 ${trackName}`, exact: true }).tap()
    assert.equal(await page.evaluate(() => window.testMyMusic.queueJumps()), 0)
    assert.equal(await player.getByRole('slider', { name: '播放进度' }).inputValue(), '17000')
    assert.ok(await queue.getByRole('list').evaluate(el => el.scrollHeight > el.clientHeight))
    const queueBounds = await queue.boundingBox()
    const progressBounds = await player.getByRole('slider', { name: '播放进度' }).boundingBox()
    assert.ok(queueBounds.y + queueBounds.height <= progressBounds.y)
    assert.equal(await queue.getByRole('button', { name: '上移' }).count(), 0)
    assert.equal(await queue.getByRole('button', { name: '拖动调整队列' }).count(), 0)
    await page.screenshot({ path: join(screenshots, 'android-queue.png') })
    await page.evaluate(() => window.testMyMusic.back())
    await queue.waitFor({ state: 'hidden' })
    await player.getByRole('region', { name: '同步歌词' }).waitFor()
    await page.evaluate(() => window.testMyMusic.back())
    await lyricPreview(player).waitFor()
    assert.equal(await page.evaluate(() => window.testMyMusic.position()), 17_000)
    await player.getByRole('button', { name: '收起播放器' }).click()

    const { tracks } = await (await page.request.get(`${origin}/api/v1/library?limit=3`)).json()
    const playlistTrack = tracks.find(track => track.title !== trackName)
    assert.ok(playlistTrack, 'Long press must target a track different from the current song')
    const testPlaylist = 'Android 验证用歌单'
    const playlistResponse = await page.request.post(`${origin}/api/v1/playlists`, {
      headers: { Origin: origin }, data: { name: testPlaylist, trackId: playlistTrack.id },
    })
    assert.equal(playlistResponse.status(), 201)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await bottom.getByRole('link', { name: '歌单', exact: true }).click()
    await page.getByRole('link', { name: new RegExp(testPlaylist) }).click()
    const nativeRow = page.locator('.collection-owned .collection-track').first()
    await nativeRow.waitFor()
    assert.equal(await nativeRow.locator('.collection-menu-trigger').count(), 0)
    assert.equal(await nativeRow.locator('.collection-track-size').textContent(), '0.9 MB')
    await assertColumnOrder(nativeRow, ['.collection-track-duration', '.collection-track-size'])
    await page.screenshot({ path: join(screenshots, 'android-bridge-playlist.png') })
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--safe-area-inset-top', '25px')
      document.documentElement.style.setProperty('--safe-area-inset-bottom', '35px')
    })
    const originalViewport = page.viewportSize()
    await page.setViewportSize({ width: originalViewport.width, height: 500 })
    const title = nativeRow.getByRole('button', { name: `播放 ${playlistTrack.title}`, exact: true })
    const nativeTouch = await page.context().newCDPSession(page)
    const beforePress = await page.evaluate(() => [window.testMyMusic.queueLoads(), window.testMyMusic.queueJumps(), window.testMyMusic.position()])
    const sheet = page.getByRole('dialog', { name: playlistTrack.title, exact: true })
    async function longPressSong() {
      await title.tap({ trial: true })
      const titleBox = await title.boundingBox()
      const touchPoint = { x: titleBox.x + titleBox.width / 2, y: titleBox.y + titleBox.height / 2 }
      await nativeTouch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint] })
      try { await sheet.waitFor() } finally {
        await nativeTouch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
      await assertCenteredSafeDialog(sheet)
    }
    const backFromModal = async dialog => {
      await page.evaluate(() => window.testMyMusic.back())
      await dialog.waitFor({ state: 'hidden' })
    }
    await longPressSong()
    assert.deepEqual(await sheet.locator('.song-action-items > :is(button,a)').allTextContents().then(items => items.map(text => text.trim())),
      [...deviceSongActions, '从歌单移除'])
    assert.deepEqual(await page.evaluate(() => [window.testMyMusic.queueLoads(), window.testMyMusic.queueJumps(), window.testMyMusic.position()]), beforePress)
    await page.screenshot({ path: join(screenshots, 'android-bridge-collection-longpress.png'), scale: 'css' })
    await sheet.getByRole('button', { name: '下载至本设备', exact: true }).tap()
    await sheet.waitFor({ state: 'hidden' })
    await page.getByRole('status').filter({ hasText: /^已下载至本设备$/ }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.testMyMusic.offlineSaves()), [{ trackId: playlistTrack.id }])
    assert.deepEqual(await page.evaluate(() => [window.testMyMusic.queueLoads(), window.testMyMusic.queueJumps(), window.testMyMusic.position()]), beforePress)
    await longPressSong()
    await sheet.getByRole('button', { name: '编辑歌曲信息', exact: true }).click()
    const androidEditor = page.getByRole('dialog', { name: '编辑歌曲', exact: true })
    await androidEditor.getByLabel('歌曲', { exact: true }).waitFor()
    assert.equal(await androidEditor.getByLabel('歌曲', { exact: true }).inputValue(), playlistTrack.title)
    assert.equal(await androidEditor.locator('input[type="file"]').count(), 0)
    await assertCenteredSafeDialog(androidEditor)
    await page.screenshot({ path: join(screenshots, 'android-bridge-song-editor.png'), scale: 'css' })
    await backFromModal(androidEditor)
    await longPressSong()
    await sheet.getByRole('button', { name: '添加至歌单', exact: true }).click()
    const androidChooser = page.getByRole('dialog', { name: '添加至歌单', exact: true })
    await androidChooser.getByRole('button', { name: '新建歌单', exact: true }).waitFor()
    await assertCenteredSafeDialog(androidChooser)
    await page.screenshot({ path: join(screenshots, 'android-bridge-add-to-playlist.png'), scale: 'css' })
    await backFromModal(androidChooser)
    assert.deepEqual(await page.evaluate(() => [window.testMyMusic.queueLoads(), window.testMyMusic.queueJumps(), window.testMyMusic.position()]), beforePress)

    assert.equal(await page.getByRole('button', { name: '歌单排序', exact: true }).count(), 0)
    const managementTrigger = page.getByRole('button', { name: '歌单更多操作', exact: true })
    await managementTrigger.click()
    const management = page.getByRole('menu', { name: '歌单更多操作' })
    await management.getByRole('menuitem', { name: '修改歌单名称', exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'android-bridge-playlist-management.png') })
    await backFromModal(management)
    await managementTrigger.click()
    await management.getByRole('menuitem', { name: '修改歌单名称', exact: true }).click()
    const androidRename = page.getByRole('dialog', { name: '修改歌单名称', exact: true })
    await androidRename.getByLabel('歌单名称').waitFor()
    await assertCenteredSafeDialog(androidRename, { compact: true })
    await page.screenshot({ path: join(screenshots, 'android-bridge-playlist-rename.png'), scale: 'css' })
    await page.evaluate(() => window.testMyMusic.back())
    await androidRename.waitFor({ state: 'hidden' })
    await managementTrigger.click()
    await management.getByRole('menuitem', { name: '删除歌单', exact: true }).click()
    const androidDelete = page.getByRole('dialog', { name: `删除歌单「${testPlaylist}」？`, exact: true })
    await androidDelete.waitFor()
    await assertCenteredSafeDialog(androidDelete, { compact: true })
    assert.equal(await androidDelete.locator('p').count(), 0)
    assert.deepEqual(await androidDelete.getByRole('button').allTextContents().then(items => items.map(text => text.trim())), ['取消', '删除歌单'])
    await page.screenshot({ path: join(screenshots, 'android-bridge-playlist-delete.png'), scale: 'css' })
    await androidDelete.getByRole('button', { name: '取消', exact: true }).click()
    await androidDelete.waitFor({ state: 'hidden' })
    await page.setViewportSize(originalViewport)
    await page.evaluate(() => {
      document.documentElement.style.removeProperty('--safe-area-inset-top')
      document.documentElement.style.removeProperty('--safe-area-inset-bottom')
    })
    await page.getByRole('heading', { name: testPlaylist, exact: true }).waitFor()
    await page.evaluate(() => window.testMyMusic.back())
    await page.waitForURL(`${origin}/#/playlists`)

    const lanBadge = page.getByRole('button', { name: '内网 · 已连接' })
    const wanBadge = page.getByRole('button', { name: '外网 · 已连接' })
    const outage = page.locator('.app-header').getByRole('button', { name: '连接不可用', exact: true })
    await lanBadge.waitFor()
    assert.equal((await lanBadge.textContent()).trim(), '内网连接')
    await simulateNetwork(false, true)
    await page.waitForFunction(() => window.testMyMusic.reportedNetwork() === 'wan')
    await wanBadge.waitFor()
    assert.equal((await wanBadge.textContent()).trim(), '外网连接')
    assert.equal(await outage.count(), 0)
    await simulateNetwork(false, false)
    await outage.waitFor()
    assert.equal((await outage.textContent()).trim(), '连接不可用')
    await outage.tap()
    const unavailableRoutes = page.getByRole('dialog', { name: '连接状态' })
    await unavailableRoutes.getByRole('img', { name: '外网 · 不可用', exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'android-connection-outage.png'), scale: 'css' })
    await page.evaluate(() => window.testMyMusic.setNetwork(true, false))
    await unavailableRoutes.getByRole('button', { name: '重新检测', exact: true }).tap()
    await outage.waitFor({ state: 'hidden' })
    await unavailableRoutes.getByRole('button', { name: '关闭', exact: true }).tap()
    await unavailableRoutes.waitFor({ state: 'hidden' })
    await lanBadge.waitFor()
    await bottom.getByRole('link', { name: '首页', exact: true }).tap()
    await lanBadge.click()
    const connections = page.getByRole('dialog', { name: '连接状态' })
    await connections.getByRole('img', { name: 'P2P · 未启用' }).waitFor()
    await connections.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)))
    const anchor = await lanBadge.boundingBox()
    const popover = await connections.boundingBox()
    assert.ok(Math.abs(popover.y - anchor.y - anchor.height - 11) <= 1)
    assert.ok(popover.width <= 352 && popover.x >= 0 && anchor.width >= 44)
    assert.deepEqual(await connections.locator('.connection-address').allTextContents(),
      ['http://192.168.50.20:38222/', 'https://music.example.com:8443/', ''])
    assert.ok(await connections.locator('.connection-address').evaluateAll(nodes =>
      nodes.every(node => node.scrollWidth <= node.clientWidth && getComputedStyle(node).userSelect === 'text')))
    assert.equal((await lanBadge.textContent()).trim(), '内网连接')
    const reachableInk = await lanBadge.evaluate(el => getComputedStyle(el).color)
    const expandedLook = await lanBadge.evaluate(el => ({ border: getComputedStyle(el).borderTopWidth, background: getComputedStyle(el).backgroundColor }))
    assert.equal(expandedLook.border, '0px')
    assert.notEqual(expandedLook.background, 'rgba(0, 0, 0, 0)')
    await connections.getByText('4 ms', { exact: true }).waitFor()
    await connections.getByRole('img', { name: '外网 · 不可用' }).waitFor()
    assert.deepEqual(await connections.getByRole('button').allTextContents(), ['', ''])
    await page.evaluate(() => window.testMyMusic.setNetwork(true, true))
    await connections.getByRole('button', { name: '重新检测' }).click()
    const lanMark = connections.getByRole('img', { name: '内网 · 已连接' })
    const wanMark = connections.getByRole('img', { name: '外网 · 已连接' })
    await wanMark.waitFor()
    assert.equal(await lanMark.evaluate(el => getComputedStyle(el).color), reachableInk)
    assert.equal(await wanMark.evaluate(el => getComputedStyle(el).color), reachableInk)
    const highlight = () => connections.locator('.connection-lines li').evaluateAll(rows => rows
      .filter(row => getComputedStyle(row.querySelector('.connection-mark')).backgroundColor !== 'rgba(0, 0, 0, 0)')
      .map(row => row.getAttribute('data-route')))
    assert.deepEqual(await highlight(), ['lan'])
    assert.equal(await lanMark.evaluate(el => getComputedStyle(el).borderColor), 'rgba(0, 0, 0, 0)')
    assert.equal(await connections.locator('[aria-current=true]').getAttribute('data-route'), 'lan')
    await page.screenshot({ path: join(screenshots, 'android-connection.png') })
    async function captureConnection(name) {
      const frame = await connections.boundingBox()
      const size = page.viewportSize()
      await page.screenshot({ path: join(screenshots, name), scale: 'css',
        clip: { x: 0, y: 0, width: size.width, height: Math.ceil(frame.y + frame.height + 14) } })
    }
    await captureConnection('connection-release-lan.png')
    await page.evaluate(() => window.testMyMusic.setNetwork(false, true))
    await connections.getByRole('button', { name: '重新检测' }).click()
    await wanBadge.waitFor()
    assert.equal(await connections.locator('[aria-current=true]').getAttribute('data-route'), 'wan')
    assert.deepEqual(await highlight(), ['wan'])
    assert.equal(await page.locator('.login-form').count(), 0)
    await captureConnection('connection-release-wan.png')
    await connections.getByRole('button', { name: '关闭' }).click()
    assert.equal(await wanBadge.evaluate(el => document.activeElement === el), true)
    await page.evaluate(() => window.testMyMusic.setNetwork(true, true))
    await lanBadge.waitFor({ timeout: 8_000 })

    await page.getByRole('link', { name: '我的', exact: true }).click()
    const update = page.getByRole('region', { name: '应用更新' })
    const check = update.getByRole('button', { name: '检查更新' })
    const manifest = { versionCode: 7, versionName: '1.6.1', sha256: 'a'.repeat(64), publishedAt: '2026-12-10T10:00:00Z', notes: '' }
    await update.getByText('暂无发布版本').waitFor()
    releaseResponse = { status: 200, json: {} }
    await check.click()
    await update.getByText('发布版本清单无效').waitFor()
    releaseResponse = { status: 200, json: { ...manifest, versionCode: 6, versionName: '1.6.0' } }
    await check.click()
    await update.getByText('当前版本已是最新').waitFor()
    assert.equal(await update.getByRole('button', { name: '安装更新' }).count(), 0)
    releaseResponse = { status: 503, json: { detail: '暂时无法读取更新' } }
    await check.click()
    await update.getByText('暂时无法读取更新').waitFor()
    releaseResponse = { status: 200, json: manifest }
    await check.click()
    await update.getByText('已安装版本 1.6.0 · 发布版本 1.6.1').waitFor()
    await update.getByRole('button', { name: '安装更新' }).click()
    await update.getByText('已打开系统安装程序').waitFor()
    assert.deepEqual(await page.evaluate(() => window.testMyMusic.installer), {
      downloadPath: '/download/mymusic.apk', sha256: manifest.sha256, versionCode: 7,
    })
    await page.screenshot({ path: join(screenshots, 'android-bridge-update.png') })
    const settings = page.locator('.settings-page .setting-list')
    assert.deepEqual(await settings.locator('.setting-link').allTextContents(),
      ['曲库', 'NAS 下载', '播放记录', '离线曲库', '管理用户', '登录记录'])
    assert.equal(await settings.locator('svg, img').count(), 0)
    await page.getByRole('button', { name: '管理用户', exact: true }).tap()
    const users = page.getByRole('dialog', { name: '管理用户', exact: true })
    await users.getByRole('listitem').first().waitFor()
    await assertCenteredSafeDialog(users, { compact: true, insetFixture: false })
    await users.getByRole('button', { name: '关闭', exact: true }).tap()
    await page.getByRole('link', { name: '离线曲库', exact: true }).click()
    await page.getByText('上限 2 GB', { exact: true }).waitFor()
    const savedOfflineTrack = page.getByRole('button', { name: `播放 ${playlistTrack.title}`, exact: true })
    await savedOfflineTrack.waitFor()
    const queueLoadsBeforeRemoval = await page.evaluate(() => window.testMyMusic.queueLoads())
    const offlineMenu = page.getByRole('dialog', { name: playlistTrack.title, exact: true })
    async function longPressOfflineTrack() {
      await savedOfflineTrack.tap({ trial: true })
      const box = await savedOfflineTrack.boundingBox()
      const touchPoint = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      await nativeTouch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [touchPoint] })
      try { await offlineMenu.waitFor() } finally {
        await nativeTouch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      }
    }
    await longPressOfflineTrack()
    assert.deepEqual(await offlineMenu.locator('.song-action-items button').allTextContents(), ['删除离线歌曲'])
    assert.equal(await offlineMenu.locator(':disabled').count(), 0)
    await page.screenshot({ path: join(screenshots, 'android-offline-delete-menu.png'), scale: 'css' })
    await offlineMenu.getByRole('button', { name: '删除离线歌曲' }).tap()
    const deleteSong = page.getByRole('dialog', { name: '删除离线歌曲' })
    await deleteSong.getByText(`从此设备移除《${playlistTrack.title}》`, { exact: false }).waitFor()
    await deleteSong.getByRole('button', { name: '取消' }).tap()
    await deleteSong.waitFor({ state: 'hidden' })
    assert.deepEqual(await page.evaluate(() => window.testMyMusic.offlineRemovals()), [])
    await longPressOfflineTrack()
    await offlineMenu.getByRole('button', { name: '删除离线歌曲' }).tap()
    await deleteSong.getByRole('button', { name: '确认删除' }).tap()
    await savedOfflineTrack.waitFor({ state: 'detached' })
    await page.getByText('0 首离线歌曲', { exact: true }).waitFor()
    await page.getByRole('status').filter({ hasText: /^已删除离线歌曲$/ }).waitFor()
    assert.deepEqual(await page.evaluate(() => window.testMyMusic.offlineRemovals()), [{ trackId: playlistTrack.id }])
    assert.equal(await page.evaluate(() => window.testMyMusic.queueLoads()), queueLoadsBeforeRemoval)
    assert.equal((await page.request.get(origin + `/api/v1/tracks/${playlistTrack.id}`)).ok(), true)
    await page.getByRole('button', { name: /缓存上限/ }).click()
    const limits = page.getByRole('dialog', { name: '缓存上限' })
    assert.deepEqual(await limits.locator('.cache-limit-options button').allTextContents(),
      ['2 GB 当前上限', '5 GB ', '10 GB ', '20 GB '])
    await page.screenshot({ path: join(screenshots, 'android-cache-limits.png') })
    await limits.getByRole('button', { name: '20 GB', exact: true }).click()
    await page.getByText('上限 20 GB', { exact: true }).waitFor()
    const clear = page.getByRole('button', { name: '一键清空离线缓存' })
    await clear.click()
    const confirmation = page.getByRole('dialog', { name: '清空离线缓存' })
    await confirmation.getByRole('button', { name: '取消' }).click()
    assert.equal(await page.evaluate(() => window.testMyMusic.clearCount()), 0)
    await clear.click()
    await confirmation.getByRole('button', { name: '确认清空' }).click()
    await page.getByText('已用 0 MB', { exact: true }).waitFor()
    await savedOfflineTrack.waitFor({ state: 'detached' })
    assert.equal(await page.evaluate(() => window.testMyMusic.clearCount()), 1)
    await page.getByText('上限 20 GB', { exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'android-cache-cleared.png') })
  } finally {
    await browser.close()
  }
})

test('homepage uses newest artwork and aligned metadata', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1440, height: 960 } })
    const page = await context.newPage()
    const recentURL = url => url.pathname === '/api/v1/library/recent'
    const songTitle = number => number === 2 ? '沿海列车（海岸现场版）' : `示例曲目 ${number}`
    let libraryCount = 11
    await page.route(recentURL, async route => {
      const response = await route.fetch()
      const { tracks } = await response.json()
      const limit = Number(new URL(route.request().url()).searchParams.get('limit'))
      const result = Array.from({ length: Math.min(limit, libraryCount) }, (_, index) => ({
        ...tracks[index % tracks.length], id: `fixture-${index}`, title: songTitle(index + 1),
        ...(index % 2 ? { format: 'mp3', lossless: false } : {}),
      }))
      return route.fulfill({ json: { tracks: result, total: libraryCount } })
    })
    await page.route(url => url.pathname === '/api/v1/history/recent', route => route.fulfill({ json: {
      tracks: Array.from({ length: 6 }, (_, index) => ({ id: String(index), source: 'fixture', title: `试听记录 ${index + 1}` })), total: 6,
    } }))
    await page.route(url => url.pathname === '/api/v1/library/stats', route => route.fulfill({ json: {
      total: 1248, albumCount: 86, artistCount: 305, sizeBytes: 16304990000,
    } }))
    await login(page)
    const stats = page.locator('.home-library-stats')
    await stats.getByText(/1,248\s*首歌曲/).waitFor()
    await stats.getByText(/86\s*张专辑/).waitFor()
    const ambience = page.locator('.home-ambience')
    await ambience.waitFor()
    const recent = page.getByRole('region', { name: '最近添加' })
    const history = page.getByRole('region', { name: '最近播放' })
    await recent.getByText('示例曲目 10', { exact: true }).waitFor()
    const recentBounds = await recent.boundingBox()
    const historyBounds = await history.boundingBox()
    assert.ok(recentBounds && historyBounds && historyBounds.x >= recentBounds.x + recentBounds.width)
    assert.equal(await recent.locator('.track-row').count(), 10)
    assert.equal(await page.getByText('来源 / 音质', { exact: true }).count(), 0)
    const firstSong = recent.locator('.track-row').first()
    const verifyBadges = async () => {
      assert.deepEqual(await firstSong.locator('.track-title + .track-quality > span').allTextContents(), ['NAS', '无损'])
      await assertColumnOrder(firstSong, ['.track-title', '.track-quality'])
    }
    await verifyBadges()
    const starts = await recent.locator('.track-album').evaluateAll(items => items.map(item => item.getBoundingClientRect().left))
    assert.ok(Math.max(...starts.slice(0, 5)) - Math.min(...starts.slice(0, 5)) <= 1)
    assert.ok(starts[5] > starts[0])
    const historyRail = page.getByRole('region', { name: '最近播放' }).locator('.home-track-rail')
    await recent.getByRole('button', { name: '最近添加下一组' }).click()
    await page.waitForFunction(() => document.querySelector('[aria-label="最近添加"] .home-track-rail').scrollLeft > 100)
    assert.equal(await historyRail.evaluate(el => el.scrollLeft), 0)
    assert.equal(await historyRail.locator('.track-row').count(), 6)
    await recent.getByRole('button', { name: '最近添加上一组' }).click()
    await page.waitForFunction(() => document.querySelector('[aria-label="最近添加"] .home-track-rail').scrollLeft < 1)
    await page.locator('.overtone-hero-art img').first().waitFor()
    await page.screenshot({ path: join(screenshots, 'overtone-aligned-home.png') })
    const badge = page.getByRole('button', { name: '外网 · 已连接' })
    await badge.click()
    const routes = page.getByRole('dialog', { name: '连接状态' })
    await routes.getByRole('img', { name: 'P2P · 未启用' }).waitFor()
    await routes.getByText(/^[0-9]+ ms$/).waitFor()
    assert.equal(await routes.locator('[aria-current=true]').getAttribute('data-route'), 'wan')
    assert.doesNotMatch(await routes.innerText(), /Ping|连接/)
    assert.equal(await routes.locator('[data-route=wan] .connection-address').textContent(), origin + '/')
    await routes.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)))
    assert.equal(await routes.evaluate(node => getComputedStyle(node).opacity), '1')
    await page.screenshot({ path: join(screenshots, 'web-connection.png') })
    await page.keyboard.press('Escape')
    await routes.waitFor({ state: 'hidden' })
    assert.equal(await badge.evaluate(el => document.activeElement === el), true)
    await page.setViewportSize({ width: 390, height: 844 })
    await stats.waitFor({ state: 'hidden' })
    await badge.click()
    await routes.getByRole('img', { name: 'P2P · 未启用' }).waitFor()
    await routes.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)))
    const inset = await routes.boundingBox()
    assert.ok(inset.x >= 0 && inset.x + inset.width <= 390)
    assert.ok(await routes.locator('.connection-address').evaluateAll(nodes =>
      nodes.every(node => node.scrollWidth <= node.clientWidth)))
    await page.screenshot({ path: join(screenshots, 'web-mobile-connection.png') })
    await routes.getByRole('button', { name: '关闭' }).click()
    for (const count of [0, 1, 2, 3, 4, 11]) {
      libraryCount = count
      await page.reload()
      if (count === 0) await recent.getByText('曲库中还没有歌曲').waitFor()
      else await recent.getByText(songTitle(Math.min(count, 3)), { exact: true }).waitFor()
      assert.equal(await recent.getByRole('listitem').count(), Math.min(count, 3))
      const history = page.getByRole('region', { name: '最近播放' })
      await history.getByText('试听记录 3', { exact: true }).waitFor()
      assert.equal(await history.getByRole('listitem').count(), 3)
      for (const section of [recent, history]) {
        await section.getByRole('link', { name: '查看全部' }).waitFor()
        assert.equal(await section.getByRole('button', { name: /[上下]一组/ }).count(), 0)
        const bounds = await section.boundingBox()
        const rows = await section.getByRole('listitem').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
        rows.forEach((row, index) => {
          assert.ok(Math.abs(row.x - bounds.x) <= 1 && Math.abs(row.width - bounds.width) <= 2)
          if (index) assert.ok(row.top >= rows[index - 1].bottom - 1)
        })
      }
    }
    await verifyBadges()
    const longTitle = recent.getByRole('button', { name: songTitle(2), exact: true })
    assert.ok(await longTitle.evaluate(button => button.scrollWidth <= button.clientWidth + 1 && button.scrollHeight <= button.clientHeight + 1))
    assert.ok((await page.locator('.overtone-hero').boundingBox()).height >= 180)
    await page.screenshot({ path: join(screenshots, 'mobile-home.png'), scale: 'css' })
    await recent.getByRole('link', { name: '查看全部' }).click()
    await page.getByRole('heading', { name: '最近添加', level: 1 }).waitFor()
    await page.getByText('示例曲目 11', { exact: true }).waitFor()
    await page.goBack()
    await page.getByRole('region', { name: '最近播放' }).getByRole('link', { name: '查看全部' }).click()
    await page.getByRole('heading', { name: '播放记录', level: 1 }).waitFor()
  } finally { await browser.close() }
})

test('home rails independently fetch in tens past the old display cap and retry in place', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 960 }, reducedMotion: 'reduce' })
    const requested = { recent: [], history: [] }
    let fail = true
    const fixture = (kind, count, prefix) => async route => {
      const params = new URL(route.request().url()).searchParams
      assert.equal(params.get('limit'), '10')
      const start = Number(params.get('cursor') ?? 0)
      requested[kind].push(start)
      if (kind === 'recent' && start === 10 && fail) {
        fail = false
        return route.fulfill({ status: 503, json: { detail: '这组歌曲暂时无法加载' } })
      }
      const tracks = Array.from({ length: Math.min(10, count - start) }, (_, index) => {
        const i = start + index + 1
        return { id: prefix + i, title: prefix + i, artist: '测试歌手', album: '测试专辑', nas: true, lossless: true }
      })
      return route.fulfill({ json: { tracks, total: count, nextCursor: start + 10 < count ? String(start + 10) : null } })
    }
    await page.route(url => url.pathname === '/api/v1/library/recent', fixture('recent', 125, '入库曲目 '))
    await page.route(url => url.pathname === '/api/v1/history/recent', fixture('history', 15, '最近听过 '))
    await login(page)
    const recent = page.getByRole('region', { name: '最近添加', exact: true })
    const history = page.getByRole('region', { name: '最近播放', exact: true })
    const rail = recent.locator('.home-track-rail')
    const next = recent.getByRole('button', { name: '最近添加下一组' })
    await recent.getByText('入库曲目 10', { exact: true }).waitFor()
    await history.getByText('最近听过 10', { exact: true }).waitFor()
    assert.deepEqual(requested, { recent: [0], history: [0] })
    await next.click()
    await recent.getByText('这组歌曲暂时无法加载', { exact: true }).waitFor()
    assert.equal(await recent.getByRole('listitem').count(), 10)
    const scrolled = await rail.evaluate(rail => rail.scrollLeft)
    assert.ok(scrolled > 100)
    await recent.getByRole('button', { name: '重试', exact: true }).click()
    await recent.getByText('入库曲目 20', { exact: true }).waitFor()
    assert.ok(await rail.evaluate(rail => rail.scrollLeft) >= scrolled)
    const afterRetry = await rail.evaluate(rail => rail.scrollLeft)
    await page.evaluate(() => window.dispatchEvent(new Event('mymusic:history')))
    await page.waitForFunction(() => !document.querySelector('[aria-label="最近播放"] .loading'))
    assert.equal(await rail.evaluate(rail => rail.scrollLeft), afterRetry)
    assert.equal(requested.recent.filter(offset => offset === 0).length, 1)
    assert.ok(requested.history.every(offset => offset === 0))

    for (let i = 2; i <= 24; i++) {
      await next.click()
      const title = recent.getByText(`入库曲目 ${i * 5 + 1}`, { exact: true })
      await title.waitFor()
      const viewport = await rail.boundingBox()
      await page.waitForFunction(({ text, x, width }) => {
        const item = [...document.querySelectorAll('[aria-label="最近添加"] .track-title')].find(el => el.textContent === text)
        const box = item?.getBoundingClientRect()
        return box && box.x >= x && box.right <= x + width + 1
      }, { text: `入库曲目 ${i * 5 + 1}`, x: viewport.x, width: viewport.width })
    }
    assert.equal(await next.isDisabled(), true)
    assert.equal(await recent.getByRole('listitem').count(), 125)
    assert.deepEqual(requested.recent, [0, 10, 10, ...Array.from({ length: 11 }, (_, i) => 20 + i * 10)])
    await recent.screenshot({ path: join(screenshots, 'overtone-home-final-column.png') })
    const endPosition = await rail.evaluate(rail => rail.scrollLeft)
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('mymusic:track', {
      detail: { id: '入库曲目 125', title: '曲目 125 修改后' },
    })))
    await recent.getByText('曲目 125 修改后', { exact: true }).waitFor()
    assert.equal(await rail.evaluate(rail => rail.scrollLeft), endPosition)
    assert.equal(await history.getByRole('listitem').count(), 10)
    await history.getByRole('button', { name: '最近播放下一组' }).click()
    await history.getByText('最近听过 15', { exact: true }).waitFor()
    assert.equal(await history.getByRole('listitem').count(), 15)

  } finally { await browser.close() }
})

test('profile previews a circular crop and saves only the confirmed 512px avatar', { timeout: 45_000 }, async () => {
  await mkdir(screenshots, { recursive: true })
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1180, height: 760 } })
    const page = await context.newPage()
    await login(page)
    const welcome = page.getByRole('link', { name: `打开 ${username} 的个人资料`, exact: true })
    await welcome.getByText(`哈喽，${username}`, { exact: true }).waitFor()
    await welcome.locator('.cover-placeholder').waitFor()
    await welcome.click()
    const avatar = page.getByRole('button', { name: '更换头像' })
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), avatar.click()])
    const photo = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 2400
      canvas.height = 900
      const ctx = canvas.getContext('2d')
      const pixels = ctx.createImageData(canvas.width, canvas.height)
      for (let i = 0; i < pixels.data.length; i += 65536) {
        crypto.getRandomValues(pixels.data.subarray(i, i + 65536))
      }
      ctx.putImageData(pixels, 0, 0)
      const sky = ctx.createLinearGradient(0, 0, 0, 900)
      sky.addColorStop(0, '#515682')
      sky.addColorStop(.65, '#efbda7')
      sky.addColorStop(1, '#dc9e9e')
      ctx.fillStyle = sky
      ctx.fillRect(700, 0, 1000, 900)
      ctx.fillStyle = '#ffe1ac'
      ctx.beginPath()
      ctx.arc(1300, 340, 90, 0, 2 * Math.PI)
      ctx.fill()
      for (let ridge = 0; ridge < 3; ridge++) {
        ctx.fillStyle = ['#977e98', '#6b6b89', '#504d70'][ridge]
        ctx.beginPath()
        ctx.moveTo(700, 900)
        for (let x = 700; x <= 1700; x += 5) {
          ctx.lineTo(x, 500 + 100 * ridge + 70 * Math.sin(x / 136 + ridge) + 30 * Math.cos(x / 70))
        }
        ctx.lineTo(1700, 900)
        ctx.fill()
      }
      return canvas.toDataURL('image/png').split(',')[1]
    })
    const buffer = Buffer.from(photo, 'base64')
    assert.ok(buffer.length > 2 * 1024 * 1024)
    await chooser.setFiles({ name: 'landscape.png', mimeType: 'image/png', buffer })
    const crop = page.getByRole('dialog', { name: '裁剪头像' })
    await crop.getByRole('slider').waitFor()
    await crop.getByRole('button', { name: '取消' }).click()
    await page.locator('input[type=file]').setInputFiles({ name: 'landscape.png', mimeType: 'image/png', buffer })
    await crop.getByRole('slider').fill('2')
    const preview = crop.locator('canvas')
    const initial = await preview.evaluate(canvas => canvas.toDataURL())
    await preview.focus()
    await page.keyboard.press('ArrowRight')
    const expected = await preview.evaluate(canvas => canvas.toDataURL().split(',')[1])
    assert.notEqual(initial.split(',')[1], expected)
    await page.screenshot({ path: join(screenshots, 'overtone-avatar-crop.png') })
    await page.route('**/api/v1/auth/profile', route => route.fulfill({ status: 503, json: { detail: '稍后重试' } }), { times: 1 })
    await crop.getByRole('button', { name: '保存头像' }).click()
    await crop.getByText('稍后重试').waitFor()
    await crop.getByRole('button', { name: '保存头像' }).click()
    await page.getByText('头像已更新').waitFor()
    assert.equal(await page.getByText(/个人 Logo/).count(), 0)
    assert.equal(await page.getByRole('button', { name: '恢复默认头像', exact: true }).count(), 0)
    const { user } = await (await context.request.get(`${origin}/api/v1/auth/session`)).json()
    const saved = await (await context.request.get(origin + user.avatarUrl)).body()
    assert.ok(saved.length <= 2 * 1024 * 1024)
    assert.deepEqual([saved.readUInt32BE(16), saved.readUInt32BE(20)], [512, 512])
    assert.deepEqual(saved, Buffer.from(expected, 'base64'))
    await page.getByRole('link', { name: '首页', exact: true }).click()
    const homeAvatar = welcome.locator('img')
    await homeAvatar.waitFor()
    assert.equal(await homeAvatar.getAttribute('src'), user.avatarUrl)
    await page.waitForFunction(() => document.querySelector('.overtone-welcome img')?.naturalWidth === 512)
    await page.screenshot({ path: join(screenshots, 'home-welcome-desktop.png'), scale: 'css' })
    const phone = await browser.newContext({ ...devices['Pixel 7'], storageState: await context.storageState() })
    const mobile = await phone.newPage()
    await mobile.goto(origin)
    const mobileWelcome = mobile.getByRole('link', { name: `打开 ${username} 的个人资料`, exact: true })
    await mobileWelcome.locator('img').waitFor()
    assert.equal(await mobileWelcome.locator('img').getAttribute('src'), user.avatarUrl)
    assert.ok((await mobileWelcome.boundingBox()).height >= 44)
    await mobile.waitForFunction(() => document.querySelector('.overtone-welcome img')?.naturalWidth === 512)
    await mobile.screenshot({ path: join(screenshots, 'home-welcome-mobile.png'), scale: 'css' })
    await mobileWelcome.click()
    await mobile.getByRole('button', { name: '更换头像' }).locator('img').waitFor()
    await mobile.screenshot({ path: join(screenshots, 'overtone-mobile-profile.png') })
  } finally { await browser.close() }
})

test('song search independently pages 23 NAS and 11 network songs on desktop and mobile', async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
    await login(page)
    const { tracks: [sample] } = await (await page.request.get(`${origin}/api/v1/library`)).json()
    const localSongs = Array.from({ length: 23 }, (_, i) => ({ ...sample, id: `local-${i}`, title: `本地曲目 ${i+1}` }))
    const netSongs = Array.from({ length: 11 }, (_, i) => ({
      id: `net-${i}`, source: 'kw', title: `网络曲目 ${i+1}`, artist: '歌手',
      artists: [{ id: 'net-artist', name: '网络歌手' }], album: '网络专辑', durationMs: 180000,
      ...(i === 0 ? { localTrack: localSongs[0], localTrackId: localSongs[0].id } : {}),
    }))
    const sourceName = '名称较长的音乐音源'
    await page.route('**/api/v1/online/sources', route => route.fulfill({ json: { sources: [{ id: 'kw', name: sourceName }] } }))
    const localSongRequests = []
    await page.route('**/api/v1/library?*', route => {
      const params = new URL(route.request().url()).searchParams
      if (params.get('query') !== '分页') return route.continue()
      assert.equal(params.get('limit'), '10')
      assert.equal(params.get('field'), null)
      const start = Number(params.get('offset'))
      localSongRequests.push(start)
      return route.fulfill({ json: { tracks: localSongs.slice(start, start + 10), total: localSongs.length } })
    })
    await page.route('**/api/v1/library/artists?*', route => {
      const params = new URL(route.request().url()).searchParams
      assert.equal(params.get('query'), '分页')
      return route.fulfill({ json: { items: [{ id: 'local-artist', name: '本地测试歌手' }], total: 1 } })
    })
    await page.route('**/api/v1/online/search?*', route => {
      const params = new URL(route.request().url()).searchParams
      if (params.get('category') === 'artists') {
        assert.equal(params.get('page'), '1')
        return route.fulfill({ json: { items: [{ id: 'net-artist', name: '网络测试歌手' }], total: 1, page: 1 } })
      }
      assert.equal(params.get('pageSize'), '10')
      const pageNumber = Number(params.get('page'))
      const start = (pageNumber - 1) * 10
      return route.fulfill({ json: { tracks: netSongs.slice(start, start + 10), total: netSongs.length, page: pageNumber } })
    })
    await page.goto(`${origin}/#/search?q=分页`)
    const local = page.getByRole('region', { name: 'NAS 资源' })
    const net = page.getByRole('region', { name: '网络资源' })
    await local.getByText('第 1 / 3 页').waitFor()
    await net.getByText('第 1 / 2 页').waitFor()
    assert.equal(await page.getByRole('tablist', { name: '搜索结果范围' }).count(), 0)
    await checkSearchField(page)
    assert.equal(await local.locator('.track-row').count(), 10)
    assert.equal(await net.locator('.track-row').count(), 10)
    const [localBounds, netBounds, sourceBounds] = await Promise.all([
      local.boundingBox(), net.boundingBox(), page.locator('summary[aria-label="音乐源"]').boundingBox(),
    ])
    assert.ok(localBounds.x + localBounds.width <= netBounds.x)
    assert.ok(Math.abs(localBounds.y - netBounds.y) <= 1)
    assert.ok(sourceBounds.x >= netBounds.x && sourceBounds.x + sourceBounds.width <= netBounds.x + netBounds.width + 1)
    const matchedRow = net.locator('.track-row').first()
    const unmatched = net.locator('.track-row').nth(1)
    assert.match(await matchedRow.locator('.track-row-size').textContent(), /\d.* MB$/)
    assert.equal(await unmatched.locator('.track-row-size').textContent(), '')
    assert.equal(await unmatched.locator('.track-row-size').getAttribute('title'), null)
    assert.equal(await unmatched.locator('.track-duration').textContent(), '3:00')
    assert.equal(await matchedRow.locator('.track-title').innerText(), localSongs[0].title)
    assert.equal(await matchedRow.locator('.track-title-line').getByText('NAS', { exact: true }).count(), 1)
    assert.equal(await matchedRow.getByText('网络', { exact: true }).count(), 0)
    assert.equal(await matchedRow.getByText('NAS 已收录', { exact: true }).count(), 0)
    assert.equal(await matchedRow.locator('.track-artist a').first().getAttribute('href'), '#/library/artists/' + sample.artists[0].id)
    assert.match(await net.locator('.track-row').nth(1).locator('.track-artist a').first().getAttribute('href'), /^#\/online\/kw\/artists\//)
    const rowsAligned = section => section.locator('.track-row').first().evaluate(row => {
      const center = selector => {
        const { y, height } = row.querySelector(selector).getBoundingClientRect()
        return y + height / 2
      }
      return Math.abs(center('.track-cover') - center('.track-actions')) <= 2
    })
    assert.equal(await rowsAligned(net), true)
    assert.equal(await page.locator('.lucide-pencil').count(), 0)
    await page.screenshot({ path: join(screenshots, 'song-search-network-desktop.png'), scale: 'css' })
    await page.setViewportSize({ width: 390, height: 844 })
    await searchScope(page, 'NAS 资源').press('ArrowRight')
    await net.waitFor()
    await local.waitFor({ state: 'hidden' })
    await checkSearchToolbar(page)
    assert.equal(await unmatched.locator('.track-row-size').textContent(), '')
    await page.screenshot({ path: join(screenshots, 'song-search-network-mobile.png'), scale: 'css' })
    await page.setViewportSize({ width: 1366, height: 900 })
    await matchedRow.getByRole('button', { name: `${localSongs[0].title} 更多操作`, exact: true }).click()
    const matchedActions = page.getByRole('menu', { name: `${localSongs[0].title} 更多操作` })
    assert.deepEqual(await menuItemTexts(matchedActions), songActions)
    assert.equal(await browserSongDownload(matchedActions).isEnabled(), true)
    await matchedActions.getByRole('menuitem', { name: '编辑歌曲信息', exact: true }).click()
    const edit = page.getByRole('dialog', { name: '编辑歌曲' })
    assert.equal(await edit.getByLabel('歌曲', { exact: true }).inputValue(), localSongs[0].title)
    await edit.getByRole('button', { name: '关闭' }).click()
    await unmatched.getByRole('button', { name: `${netSongs[1].title} 更多操作`, exact: true }).click()
    const unmatchedActions = page.getByRole('menu', { name: `${netSongs[1].title} 更多操作` })
    assert.deepEqual(await menuItemTexts(unmatchedActions), songActions)
    assert.equal(await browserSongDownload(unmatchedActions).isEnabled(), true)
    assert.equal(await unmatchedActions.getByRole('menuitem', { name: '编辑歌曲信息', exact: true }).isDisabled(), true)
    assert.equal(await edit.count(), 0)
    await page.keyboard.press('Escape')
    await net.getByRole('button', { name: '下一页' }).click()
    await net.getByText('网络曲目 11', { exact: true }).waitFor()
    assert.equal(await net.locator('.track-row').count(), 1)
    assert.equal(await local.locator('.track-row').count(), 10)
    await local.getByRole('button', { name: '下一页' }).click()
    await local.getByText('本地曲目 11', { exact: true }).waitFor()
    await local.getByRole('button', { name: '下一页' }).click()
    await local.getByText('本地曲目 23', { exact: true }).waitFor()
    assert.equal(await local.locator('.track-row').count(), 3)
    assert.equal(await rowsAligned(local), true)
    assert.equal(await net.locator('.track-number').innerText(), '11')
    await page.setViewportSize({ width: 430, height: 844 })
    const wideInput = await checkSearchToolbar(page)
    await page.setViewportSize({ width: 320, height: 844 })
    assert.ok(await checkSearchToolbar(page) < wideInput)
    await page.locator('summary[aria-label="音乐源"]').click()
    const menu = page.getByRole('group', { name: '音乐源', exact: true })
    await menu.getByRole('button', { name: sourceName, exact: true }).waitFor()
    const bounds = await menu.boundingBox()
    assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 320)
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })
    await page.setViewportSize({ width: 390, height: 844 })
    await checkSearchToolbar(page)
    await selectSearchScope(page, 'NAS 资源')
    assert.equal(await page.locator('summary[aria-label="音乐源"]').count(), 0)
    await net.waitFor({ state: 'hidden' })
    assert.equal(await rowsAligned(local), true)
    const previousRequests = localSongRequests.length
    await searchKind(page, '歌手').click()
    await local.getByRole('region', { name: 'NAS 歌手' }).getByRole('link', { name: '本地测试歌手' }).waitFor()
    await local.getByText('本地曲目 23', { exact: true }).waitFor()
    assert.match(await searchScope(page, 'NAS 资源').getAttribute('aria-label'), /1 位/)
    await selectSearchScope(page, '网络资源')
    await net.getByRole('link', { name: '网络测试歌手' }).waitFor()
    assert.equal(localSongRequests.length, previousRequests)
    await selectSearchScope(page, 'NAS 资源')
    assert.equal(await local.locator('.track-row').count(), 3)
  } finally {
    await browser.close()
  }
})

test('native search download choices distinguish NAS-only from the device cache', { timeout: 60_000 }, async () => {
  const browser = await chromium.launch()
  const local = { id: 'search-device-local', title: '设备直存歌曲', artist: '合成歌手', nas: true, size: 384, mediaRevision: 'local-1', durationMs: 60_000 }
  const indexed = { ...local, id: 'search-device-indexed', title: '设备联动歌曲', mediaRevision: 'indexed-1' }
  const remote = { id: 'search-device-remote', source: 'kw', title: indexed.title, artist: indexed.artist, durationMs: indexed.durationMs }
  const nasOnlyTrack = { ...indexed, id: 'search-nas-only-indexed', title: '仅入库验收', mediaRevision: 'nas-only-1' }
  const nasOnly = { ...remote, id: 'search-nas-only-remote', title: nasOnlyTrack.title }
  const onlineTracks = [remote, nasOnly]
  const indexedTracks = new Map([[remote.id, indexed], [nasOnly.id, nasOnlyTrack]])
  const owner = { id: 'device-owner', username: '示例用户', role: 'member' }
  try {
    for (const platform of ['android', 'windows']) {
      const android = platform === 'android'
      const windows = platform === 'windows'
      const page = await browser.newPage(android ? devices['Pixel 7'] : { viewport: { width: 1280, height: 880 } })
      try {
        page.setDefaultTimeout(9_000)
        let profile = owner
        const jobs = new Map()
        const submissions = []
        const search = `${origin}/#/search?q=设备&scope=network`
        await page.addInitScript(({ platform }) => {
          const storageKey = 'test:device-download-cache'
          const readCache = () => JSON.parse(sessionStorage.getItem(storageKey) || '{"calls":[],"tracks":[],"pending":[]}')
          const writeCache = value => sessionStorage.setItem(storageKey, JSON.stringify(value))
          const listeners = new Set()
          const nativeListeners = new Map()
          let listenerIndex = 0
          let finishAndroidSave
          const connection = { revision: 1, active: 'lan', status: 'lan', routes: {
            lan: { url: location.origin, status: 'reachable' }, wan: { url: location.origin, status: 'unknown' },
          } }
          const cacheMetadata = { usedBytes: 0, limitBytes: 2 ** 31, limitGb: 2, playingOffline: false }
          const save = id => {
            const cache = readCache()
            cache.calls.push(id)
            cache.pending.push({ id, title: '等待缓存', received: 0, total: 384 })
            writeCache(cache)
          }
          window.searchDeviceFixture = {
            calls: () => readCache().calls,
            finishAndroidSave: () => finishAndroidSave?.({ status: 'saved' }),
            publish: tracks => {
              writeCache({ ...readCache(), tracks, pending: [] })
              for (const listener of listeners) listener()
              for (const [name, callback] of nativeListeners.values()) if (name === 'offlineChanged') callback({})
            },
          }
          if (platform === 'windows') {
            window.overtoneDesktop = {
              getConnectionState: async () => connection, getSessionState: async () => ({ hasSession: true }),
              getAppVersion: async () => ({ versionCode: 1, versionName: '1.0.0' }), checkUpdate: async () => null,
              saveTrack: async id => { save(id); for (const listener of listeners) listener() },
              syncPlaylists: async () => {}, protect: async () => {},
              listOffline: async () => {
                const cache = readCache()
                return { ...cacheMetadata, ...cache, pinnedIds: cache.calls, playlists: [] }
              },
              onOfflineChanged: callback => { listeners.add(callback); return () => listeners.delete(callback) },
            }
          }
          if (platform === 'android') {
            const methods = {
              getAppVersion: async () => ({ versionCode: 1, versionName: '1.0.0' }),
              getSessionState: async () => ({ hasSession: true }), getConnectionState: async () => connection,
              getPlaybackState: async () => ({ index: -1, playing: false, mode: 'sequential', volume: 1 }),
              setAppearance: async () => {}, control: async () => {},
              request: async ({ path, method, body }) => {
                const response = await fetch(path, { method, ...(body === undefined ? {} : {
                  headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
                }) })
                return { status: response.status, data: await response.json().catch(() => null) }
              },
              saveOffline: async ({ trackId }) => { save(trackId); return new Promise(resolve => { finishAndroidSave = resolve }) },
              listOffline: async () => ({ ...cacheMetadata, tracks: readCache().tracks.map(track => ({
                id: track.id, title: track.title, artist: track.artist, source: 'local', mediaRevision: track.mediaRevision,
                sizeBytes: track.size, durationMs: track.durationMs, streamPath: `/api/v1/tracks/${track.id}/audio?revision=${track.mediaRevision}`,
              })) }),
              removeListener: async ({ callbackId }) => nativeListeners.delete(callbackId),
            }
            window.androidBridge = {}
            window.Capacitor = {
              PluginHeaders: [{ name: 'MyMusicNative', methods: [...Object.keys(methods).map(name => ({ name, rtype: 'promise' })),
                { name: 'addListener', rtype: 'callback' }] }],
              nativePromise: async (_plugin, method, options) => methods[method](options),
              nativeCallback: (_plugin, _method, options, callback) => {
                const callbackId = String(++listenerIndex)
                nativeListeners.set(callbackId, [options.eventName, callback])
                return Promise.resolve(callbackId)
              },
            }
          }
        }, { platform })
        await page.route('**/healthz', route => route.fulfill({ json: { service: 'mymusic', lan: true } }))
        await page.route('**/download/**', route => route.fulfill({ status: 404, json: { detail: '没有合成更新' } }))
        await page.route('**/api/v1/**', route => {
          const fixtures = {
            '/api/v1/favorites': { tracks: [], total: 0 },
            '/api/v1/favorites/online': { pending: [] },
            '/api/v1/playlists': { playlists: [] },
            '/api/v1/preferences': { mode: 'sequential' },
          }
          const json = fixtures[new URL(route.request().url()).pathname]
          return json ? route.fulfill({ json }) : route.fulfill({ status: 404, json: { detail: '未配置合成数据' } })
        })
        await page.route('**/api/v1/auth/session', route => route.fulfill({ json: { authenticated: true, user: profile } }))
        await page.route('**/api/v1/online/sources', route => route.fulfill({ json: { sources: [{ id: remote.source, name: '合成音源' }] } }))
        await page.route('**/api/v1/online/search?*', route => {
          const tracks = onlineTracks.map(track => {
            const match = indexedTracks.get(track.id)
            return jobs.get(track.id)?.trackId === match.id
              ? { ...track, localTrackId: match.id, localTrack: match, downloadStatus: 'downloaded' }
              : track
          })
          return route.fulfill({ json: { tracks, total: tracks.length, page: 1 } })
        })
        await page.route(url => url.pathname === '/api/v1/library' && url.searchParams.get('query') === '设备', route => {
          const tracks = [local, ...onlineTracks.filter(track => jobs.get(track.id)?.trackId).map(track => indexedTracks.get(track.id))]
          return route.fulfill({ json: { tracks, total: tracks.length } })
        })
        const localTracks = [local, indexed, nasOnlyTrack]
        await page.route(url => localTracks.some(track => url.pathname === `/api/v1/tracks/${track.id}`), route =>
          route.fulfill({ json: localTracks.find(track => route.request().url().endsWith(track.id)) }))
        const nasResponse = response => new URL(response.url()).pathname === '/api/v1/downloads' && response.request().method() === 'POST'
        await page.route(url => url.pathname === '/api/v1/downloads', route => {
          if (route.request().method() === 'GET') return route.fulfill({ json: { downloads: [...jobs.values()] } })
          const track = route.request().postDataJSON()
          submissions.push(track)
          const job = { ...track, status: 'downloading', queued: true }
          jobs.set(track.id, job)
          return route.fulfill({ json: job })
        })
        const updateJob = (track, fields) => jobs.set(track.id, { id: track.id, source: track.source, ...fields })
        const calls = () => page.evaluate(() => window.searchDeviceFixture.calls())
        const publish = tracks => page.evaluate(value => window.searchDeviceFixture.publish(value), tracks)
        const remoteRow = page.locator('#search-panel-network .track-row').filter({ hasText: remote.title })
        const localRow = page.locator('#search-panel-nas .track-row').filter({ hasText: local.title })
        const indexedRow = page.locator('#search-panel-nas .track-row').filter({ hasText: indexed.title })
        const nasOnlyRow = page.locator('#search-panel-network .track-row').filter({ hasText: nasOnly.title })
        const cached = row => row.locator('[aria-label="已缓存到此设备"]')
        await page.goto(search)
        const choices = await openSearchDownloads(page, remoteRow)
        if (android) {
          const viewport = page.viewportSize()
          await page.evaluate(() => {
            document.documentElement.style.setProperty('--safe-area-inset-top', '25px')
            document.documentElement.style.setProperty('--safe-area-inset-bottom', '35px')
          })
          await page.setViewportSize({ width: 320, height: 500 })
          await assertCenteredSafeDialog(choices, { compact: true })
          await page.setViewportSize(viewport)
          await page.evaluate(() => {
            document.documentElement.style.removeProperty('--safe-area-inset-top')
            document.documentElement.style.removeProperty('--safe-area-inset-bottom')
          })
        }
        await page.screenshot({ path: join(screenshots, `${platform}-search-download-options.png`), scale: 'css' })
        assert.deepEqual(submissions, [])
        assert.deepEqual(await calls(), [])
        await Promise.all([
          page.waitForResponse(nasResponse),
          downloadChoice(choices, '下载至本地').click(),
        ])
        assert.deepEqual(submissions, [{ id: remote.id, source: remote.source }])
        await waitSearchDownloadStatus(remoteRow, '等待下载至 NAS')
        assert.deepEqual(await calls(), [])
        assert.equal(await cached(remoteRow).count(), 0)
        updateJob(remote, { status: 'downloading', queued: false })
        await waitSearchDownloadStatus(remoteRow, '正在下载至 NAS')
        await page.screenshot({ path: join(screenshots, `${platform}-search-downloading.png`), scale: 'css' })
        const busyChoices = await openSearchDownloads(page, remoteRow)
        for (const label of ['下载至本地', '下载至 NAS']) {
          const choice = downloadChoice(busyChoices, label)
          assert.ok(await choice.isDisabled())
          await assertDownloadSpinner(choice)
        }
        await page.keyboard.press('Escape')
        await busyChoices.waitFor({ state: 'hidden' })
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '下载歌曲')
        assert.deepEqual(await calls(), [])
        if (android) {
          updateJob(remote, { status: 'failed', stage: 'retry' })
          await waitSearchDownloadStatus(remoteRow, '等待 NAS 自动重试')
          assert.deepEqual(await calls(), [])
          updateJob(remote, { status: 'downloading', stage: 'indexing' })
          await waitSearchDownloadStatus(remoteRow, '等待 NAS 入库')
          assert.deepEqual(await calls(), [])
          assert.equal(await cached(remoteRow).count(), 0)
        }
        if (windows) {
          profile = { ...owner, id: 'other-owner' }
          updateJob(remote, { status: 'downloaded', trackId: indexed.id })
          await page.reload()
          await remoteRow.getByText('NAS', { exact: true }).waitFor()
          assert.deepEqual(await calls(), [], 'a shared NAS job must not start a different account’s device download')
          profile = owner
          await page.reload()
        } else {
          updateJob(remote, { status: 'downloaded', trackId: indexed.id })
        }
        await page.waitForFunction(id => window.searchDeviceFixture.calls().includes(id), indexed.id)
        assert.deepEqual(await calls(), [indexed.id], 'only the indexed NAS ID may reach the device bridge')
        if (android) {
          await selectSearchScope(page, 'NAS 资源')
          await indexedRow.waitFor()
          assert.equal(await cached(indexedRow).count(), 0)
          await selectSearchScope(page, '网络资源')
        }
        await waitSearchDownloadStatus(remoteRow, '正在下载至本设备')
        assert.equal(await cached(remoteRow).count(), 0)
        if (android) await page.evaluate(() => window.searchDeviceFixture.finishAndroidSave())
        else {
          await page.reload()
          await waitSearchDownloadStatus(remoteRow, '正在下载至本设备')
          assert.deepEqual(await calls(), [indexed.id], 'a queued desktop save must survive reload without being submitted twice')
          await page.getByRole('link', { name: '本地', exact: true }).click()
          const pending = page.locator('.offline-download').filter({ hasText: '等待缓存' })
          await pending.waitFor()
          await assertDownloadSpinner(pending)
          await page.goBack()
          await waitSearchDownloadStatus(remoteRow, '正在下载至本设备')
        }
        assert.equal(await cached(remoteRow).count(), 0, 'queue acceptance or a bridge response alone does not establish a cache entry')
        await publish([indexed])
        await cached(remoteRow).waitFor()
        await waitSearchDownloadStatus(remoteRow, '已在本设备')
        await publish([])
        await cached(remoteRow).waitFor({ state: 'hidden' })
        assert.deepEqual(await calls(), [indexed.id], 'cache removal must not automatically download again')
        await selectSearchScope(page, 'NAS 资源')
        const localChoices = await openSearchDownloads(page, localRow)
        assert.equal(await downloadChoice(localChoices, '下载至 NAS').isDisabled(), true)
        await downloadChoice(localChoices, '下载至本地').click()
        await page.waitForFunction(id => window.searchDeviceFixture.calls().includes(id), local.id)
        assert.deepEqual(await calls(), [indexed.id, local.id])
        assert.equal(submissions.length, 1, 'a direct NAS song must bypass SQMusic')
        assert.equal(await cached(localRow).count(), 0)
        if (android) await page.evaluate(() => window.searchDeviceFixture.finishAndroidSave())
        await publish([local])
        await cached(localRow).waitFor()

        await selectSearchScope(page, '网络资源')
        const onlyChoices = await openSearchDownloads(page, nasOnlyRow)
        assert.equal(submissions.length, 1)
        await Promise.all([page.waitForResponse(nasResponse), downloadChoice(onlyChoices, '下载至 NAS').click()])
        assert.deepEqual(submissions, [remote, nasOnly].map(({ id, source }) => ({ id, source })))
        updateJob(nasOnly, { status: 'downloaded', trackId: nasOnlyTrack.id })
        await nasOnlyRow.getByText('NAS', { exact: true }).waitFor()
        assert.deepEqual(await calls(), [indexed.id, local.id], 'NAS-only completion must not download into the device cache')
        assert.equal(await cached(nasOnlyRow).count(), 0)
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})

test('Web search chooses a browser download or NAS-only while song menus save directly', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1366, height: 900 }, acceptDownloads: true })
    const remote = { id: 'web-download-remote', source: 'kw', title: '网页下载验收', artist: '合成歌手', durationMs: 60_000 }
    const nasOnly = { ...remote, id: 'web-download-nas-only', title: '网页仅入库验收' }
    const downloads = []
    const submissions = []
    const jobs = new Map()
    page.on('download', download => downloads.push(download))
    const downloadJobs = response => new URL(response.url()).pathname === '/api/v1/downloads'
    await page.route(url => url.pathname === '/api/v1/downloads', route => {
      if (route.request().method() === 'POST') {
        const track = route.request().postDataJSON()
        submissions.push(track)
        const job = { ...track, status: 'downloading', queued: true }
        jobs.set(track.id, job)
        return route.fulfill({ json: job })
      }
      return route.fulfill({ json: { downloads: [...jobs.values()] } })
    })
    await login(page)
    const { tracks } = await (await page.request.get(`${origin}/api/v1/library`)).json()
    const existing = tracks.find(track => track.title === trackName)
    const indexed = tracks.find(track => track.title === '夜航')
    const nasOnlyTrack = tracks.find(track => track.title === '晨雾')
    assert.ok(existing && indexed && nasOnlyTrack)
    const fileUrl = track => `/api/v1/tracks/${encodeURIComponent(track.id)}/audio?download=true`

    async function assertSavedFile(download, track) {
      assert.equal(download.url(), new URL(fileUrl(track), origin).href)
      assert.equal(await download.failure(), null)
      const filename = download.suggestedFilename()
      assert.ok(filename.includes(track.title) && filename.endsWith('.wav'), `Unexpected filename: ${filename}`)
      const saved = await readFile(await download.path())
      assert.equal(saved.subarray(0, 4).toString(), 'RIFF')
      const original = await page.request.get(new URL(track.audioUrl, origin).href)
      assert.ok(original.ok())
      assert.equal(saved.compare(await original.body()), 0, 'saved audio must contain the complete NAS file')
    }

    const recent = trackRow(page)
    await recent.getByRole('button', { name: `${trackName} 更多操作`, exact: true }).click()
    const direct = browserSongDownload(page.getByRole('menu', { name: `${trackName} 更多操作`, exact: true }))
    assert.equal(await direct.getAttribute('href'), fileUrl(existing))
    assert.notEqual(await direct.getAttribute('download'), null)
    const [savedLocal] = await Promise.all([page.waitForEvent('download'), direct.click()])
    await assertSavedFile(savedLocal, existing)
    assert.equal(submissions.length, 0, 'an existing NAS track must download without requesting SQMusic')
    assert.equal(await page.getByRole('dialog', { name: '下载歌曲', exact: true }).count(), 0, 'More menu saves directly')
    assert.equal(await recent.getByLabel('已缓存到此设备', { exact: true }).count(), 0)

    await page.route('**/api/v1/online/sources', route => route.fulfill({ json: { sources: [{ id: remote.source, name: '合成音源' }] } }))
    await page.route('**/api/v1/online/search?*', route => {
      const tracks = [[remote, indexed], [nasOnly, nasOnlyTrack]].map(([track, match]) => jobs.get(track.id)?.trackId === match.id
        ? { ...track, localTrackId: match.id, localTrack: match, downloadStatus: 'downloaded' } : track)
      return route.fulfill({ json: { tracks, total: tracks.length } })
    })
    await page.goto(`${origin}/#/search?q=${encodeURIComponent(remote.title)}&scope=network`)
    const network = page.getByRole('region', { name: '网络资源', exact: true })
    const searchRow = title => network.getByRole('listitem').filter({ has: page.getByRole('button', { name: `播放 ${title}`, exact: true }) })
    const openRemoteMenu = title => network.getByRole('button', { name: `${title} 更多操作`, exact: true }).click()
    const choices = await openSearchDownloads(page, searchRow(remote.title))
    assert.equal(downloads.length, 1)
    assert.deepEqual(submissions, [], 'opening the chooser must not start a NAS download')
    const save = downloadChoice(choices, '下载至本地')
    assert.equal(await save.getAttribute('href'), null, 'a network ID is not a NAS audio path')
    await Promise.all([
      page.waitForResponse(response => downloadJobs(response) && response.request().method() === 'POST'),
      save.click(),
    ])
    assert.deepEqual(submissions, [{ id: remote.id, source: remote.source }])
    jobs.set(remote.id, { ...jobs.get(remote.id), stage: 'indexing', queued: false })
    await page.waitForResponse(async response => downloadJobs(response) && response.request().method() === 'GET' &&
      (await response.json()).downloads.some(item => item.stage === 'indexing'))
    assert.equal(downloads.length, 1, 'NAS indexing must not trigger a premature browser download')
    await waitSearchDownloadStatus(searchRow(remote.title), '等待 NAS 入库')
    await openRemoteMenu(remote.title)
    const pending = browserSongDownload(page.getByRole('menu', { name: `${remote.title} 更多操作`, exact: true }))
    assert.equal(await pending.isDisabled(), true)
    await assertDownloadSpinner(pending)
    assert.equal(await pending.evaluate(item => document.getElementById(item.getAttribute('aria-describedby'))?.textContent), '等待 NAS 入库')
    await page.keyboard.press('Escape')

    const savingIndexed = page.waitForEvent('download')
    jobs.set(remote.id, { id: remote.id, source: remote.source, status: 'downloaded', trackId: indexed.id })
    await assertSavedFile(await savingIndexed, indexed)
    assert.equal(downloads.length, 2, 'the pending browser save is handed off once')
    assert.deepEqual(submissions, [{ id: remote.id, source: remote.source }])
    await openRemoteMenu(indexed.title)
    const downloadedMenu = page.getByRole('menu', { name: `${indexed.title} 更多操作`, exact: true })
    assert.equal(await browserSongDownload(downloadedMenu).getAttribute('href'), fileUrl(indexed), 'an indexed result offers a manual download link')
    await page.keyboard.press('Escape')

    const onlyChoices = await openSearchDownloads(page, searchRow(nasOnly.title))
    assert.equal(submissions.length, 1)
    await Promise.all([
      page.waitForResponse(response => downloadJobs(response) && response.request().method() === 'POST'),
      downloadChoice(onlyChoices, '下载至 NAS').click(),
    ])
    assert.deepEqual(submissions, [remote, nasOnly].map(({ id, source }) => ({ id, source })))
    jobs.set(nasOnly.id, { id: nasOnly.id, source: nasOnly.source, status: 'downloaded', trackId: nasOnlyTrack.id })
    const nasOnlyRow = searchRow(nasOnlyTrack.title)
    await nasOnlyRow.waitFor()
    assert.equal(downloads.length, 2, 'NAS-only indexing must not start a browser file download')
    const indexedChoices = await openSearchDownloads(page, nasOnlyRow)
    assert.equal(await downloadChoice(indexedChoices, '下载至 NAS').isDisabled(), true)
    assert.equal(await downloadChoice(indexedChoices, '下载至本地').getAttribute('href'), fileUrl(nasOnlyTrack))
    assert.equal(await network.getByLabel('已缓存到此设备', { exact: true }).count(), 0)
    assert.deepEqual(await page.evaluate(() => [Boolean(window.androidBridge), Boolean(window.overtoneDesktop)]), [false, false])
  } finally { await browser.close() }
})

test('library metadata is editable through song dots at desktop and narrow Web widths without starting playback', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const desktop = await browser.newPage()
    await login(desktop)
    const row = trackRow(desktop)
    await row.locator('.track-row-size').waitFor()
    assert.equal(await row.locator('.track-row-size').textContent(), '0.9 MB')
    await assertColumnOrder(row, ['.track-duration', '.track-row-size', '.collection-menu-trigger'])
    const desktopTrigger = row.getByRole('button', { name: `${trackName} 更多操作`, exact: true })
    await desktopTrigger.click()
    const desktopMenu = desktop.getByRole('menu', { name: `${trackName} 更多操作`, exact: true })
    assert.deepEqual(await menuItemTexts(desktopMenu), songActions)
    assert.equal(await browserSongDownload(desktopMenu).isEnabled(), true)
    await desktopMenu.getByRole('menuitem', { name: '编辑歌曲信息', exact: true }).click()
    const editor = desktop.getByRole('dialog', { name: '编辑歌曲', exact: true })
    assert.equal(await editor.getByLabel('歌曲', { exact: true }).inputValue(), trackName)
    assert.equal(await editor.locator('input[type="file"]').count(), 0)
    await desktop.screenshot({ path: join(screenshots, 'desktop-song-menu-edit.png'), scale: 'css' })
    await desktop.keyboard.press('Escape')
    await desktopTrigger.press('ArrowDown')
    await desktopMenu.getByRole('menuitem', { name: '编辑歌曲信息', exact: true }).press('Enter')
    const result = await (await desktop.request.get(`${origin}/api/v1/library?query=${encodeURIComponent(trackName)}`)).json()
    const fixture = result.tracks.find(track => track.title === trackName)
    assert.ok(fixture)
    const editedTitle = `${trackName} · 浏览器编辑验收`
    let saved = false
    await desktop.route(`**/api/v1/tracks/${encodeURIComponent(fixture.id)}`, route => {
      if (route.request().method() !== 'PATCH') return route.continue()
      assert.deepEqual(route.request().postDataJSON(), { title: editedTitle })
      saved = true
      return route.fulfill({ json: { ...fixture, title: editedTitle } })
    })
    await editor.getByLabel('歌曲', { exact: true }).fill(editedTitle)
    await editor.getByRole('button', { name: '保存', exact: true }).click()
    await editor.waitFor({ state: 'hidden' })
    assert.equal(saved, true)
    await desktop.getByRole('status').filter({ hasText: '歌曲信息已保存' }).waitFor()
    await row.locator('.track-album a').click()
    const album = desktop.locator('.local-album-page')
    await album.getByRole('button', { name: '专辑操作', exact: true }).click()
    await desktop.getByRole('menu').getByText('编辑专辑资料', { exact: true }).click()
    await desktop.getByRole('dialog', { name: '编辑专辑资料' }).getByRole('button', { name: '关闭' }).click()

    const phone = await browser.newPage({ ...devices['Pixel 7'], viewport: { width: 320, height: 760 } })
    await login(phone)
    const phoneRow = trackRow(phone)
    const title = phoneRow.locator('.track-title')
    await phoneRow.locator('.track-row-size').waitFor()
    assert.equal(await phoneRow.locator('.track-row-size').textContent(), '0.9 MB')
    await assertColumnOrder(phoneRow, ['.track-duration', '.track-row-size', '.collection-menu-trigger'])
    await phoneRow.getByRole('button', { name: `${trackName} 更多操作`, exact: true }).tap()
    const menu = phone.getByRole('menu', { name: `${trackName} 更多操作`, exact: true })
    assert.deepEqual(await menuItemTexts(menu), songActions)
    assert.equal(await browserSongDownload(menu).isEnabled(), true)
    await phone.screenshot({ path: join(screenshots, 'mobile-web-song-dots.png'), scale: 'css' })
    await menu.getByRole('menuitem', { name: '编辑歌曲信息', exact: true }).click()
    const phoneEditor = phone.getByRole('dialog', { name: '编辑歌曲', exact: true })
    assert.equal(await phoneEditor.getByLabel('歌曲', { exact: true }).inputValue(), trackName)
    assert.equal(await phoneEditor.locator('input[type="file"]').count(), 0)
    assert.ok(await phone.locator('audio').evaluate(el => el.paused))
    await phone.keyboard.press('Escape')
    await title.tap()
    await phone.getByRole('button', { name: '暂停', exact: true }).first().waitFor()
  } finally { await browser.close() }
})

test('download page follows real task IDs and keeps the last successful page on service errors', { timeout: 35_000 }, async () => {
  await mkdir(screenshots, { recursive: true })
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1366, height: 900 }, colorScheme: 'dark' })
    const page = await context.newPage()
    let unavailable = false
    let retried = 0
    const queued = { id: 'local', source: 'fixture', title: '本地排队曲目', status: 'downloading', stage: 'queued', queued: true }
    const active = { id: 'direct', upstreamId: 42, source: 'fixture', title: 'SQMusic 正在下载', status: 'downloading', stage: 'loading' }
    const supplement = { id: 'supplement', upstreamId: 43, source: 'fixture', title: '正在查找补充音源', status: 'downloading', stage: 'supplement' }
    const completed = Array.from({ length: 31 }, (_, index) => ({
      id: String(index + 1), upstreamId: 100 + index, source: 'fixture', title: '已完成曲目 ' + (index + 1),
      status: 'downloaded', stage: index === 30 ? 'indexing' : 'downloaded',
      trackId: index === 30 ? undefined : 'local-' + (index + 1),
    }))
    const failed = { id: 'remote-fail', upstreamId: 778, source: 'fixture', title: 'SQMusic 下载失败', status: 'failed', error: 'SQMusic 下载失败，可重试' }
    await page.route(url => url.pathname === '/api/v1/downloads/tasks', route => {
      if (unavailable) return route.fulfill({ status: 503, json: { detail: 'SQMusic 暂时无法连接' } })
      const params = new URL(route.request().url()).searchParams
      const offset = Number(params.get('offset'))
      const limit = Number(params.get('limit'))
      const view = params.get('view')
      const tasks = view === 'active' ? [active, queued, supplement] : view === 'complete' ? completed : retried ? [] : [failed]
      return route.fulfill({ json: { tasks: tasks.slice(offset, offset + limit), total: tasks.length } })
    })
    await page.route('**/api/v1/downloads/tasks/778/retry', route => {
      assert.equal(route.request().method(), 'POST')
      retried++
      return route.fulfill({ json: { upstreamId: 778 } })
    })
    await login(page)
    await page.getByRole('link', { name: 'NAS 下载', exact: true }).click()
    await page.getByRole('heading', { name: 'NAS 下载', exact: true }).waitFor()
    await page.getByText('SQMusic 正在下载', { exact: true }).waitFor()
    await page.getByText('等待下载', { exact: true }).waitFor()
    const meterName = 'SQMusic 正在下载的下载进度（暂无百分比）'
    const meter = page.getByRole('progressbar', { name: meterName, exact: true })
    await meter.waitFor()
    assert.equal(await meter.getAttribute('aria-valuenow'), null)
    assert.equal(await page.getByRole('progressbar').count(), 1)
    const tasks = page.locator('.overtone-download-list .setting-link')
    assert.equal(await tasks.count(), 3)
    for (const task of await tasks.all()) await assertDownloadSpinner(task)
    await page.screenshot({ path: join(screenshots, 'downloads-progress-desktop.png'), scale: 'css' })
    await page.setViewportSize({ width: 320, height: 844 })
    const meterBox = await meter.boundingBox()
    assert.ok(meterBox && meterBox.width >= 16 && meterBox.width <= 32 && meterBox.x >= 0 && meterBox.x + meterBox.width <= 320)
    await page.screenshot({ path: join(screenshots, 'downloads-progress-mobile.png'), scale: 'css' })
    await page.mouse.click(meterBox.x + meterBox.width / 2, meterBox.y + meterBox.height / 2)
    const activeDetail = page.getByRole('dialog', { name: active.title, exact: true })
    const detailMeter = activeDetail.getByRole('progressbar', { name: meterName, exact: true })
    assert.equal(await detailMeter.getAttribute('aria-valuenow'), null)
    assert.equal(await detailMeter.evaluate(el => getComputedStyle(el).animationName), 'spin')
    await activeDetail.screenshot({ path: join(screenshots, 'downloads-progress-mobile-detail.png'), scale: 'css' })
    await activeDetail.getByRole('button', { name: '关闭', exact: true }).click()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    assert.equal(await meter.evaluate(node => node.getAnimations().length), 0)
    await page.screenshot({ path: join(screenshots, 'downloads-progress-reduced-motion.png'), scale: 'css' })
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    const themeToggle = page.getByRole('button', { name: '柔白主题', exact: true })
    await themeToggle.click()
    await page.screenshot({ path: join(screenshots, 'downloads-progress-mobile-light.png'), scale: 'css' })
    await themeToggle.click()
    await page.emulateMedia({ forcedColors: 'active' })
    assert.ok(await meter.isVisible())
    await page.screenshot({ path: join(screenshots, 'downloads-progress-forced-colors.png'), scale: 'css' })
    await page.emulateMedia({ forcedColors: 'none' })
    await page.setViewportSize({ width: 1366, height: 900 })
    unavailable = true
    await page.getByText('SQMusic 暂时无法连接', { exact: true }).waitFor({ timeout: 15_000 })
    assert.ok(await page.getByText(active.title, { exact: true }).isVisible())
    assert.equal(await page.getByRole('progressbar').count(), 0)
    assert.equal(await tasks.locator('.spin').count(), 0)
    unavailable = false
    await page.getByRole('button', { name: '重试', exact: true }).click()
    await meter.waitFor()
    await page.getByRole('button', {name:'已下载',exact:true}).click()
    const pager = page.getByRole('navigation', { name: '下载分页' })
    await pager.getByText('第 1 / 2 页').waitFor()
    assert.ok(await page.getByText('已入库', { exact: true }).count() > 0)
    await pager.getByRole('button', {name:'下一页',exact:true}).click()
    await pager.getByText('第 2 / 2 页').waitFor()
    await page.getByText('下载完成 · 待入库', { exact:true }).waitFor()
    assert.equal(await page.getByRole('progressbar').count(), 0)
    await page.screenshot({path:join(screenshots,'downloads-desktop-queue.png')})
    await page.getByRole('button', { name: /已完成曲目 31/ }).click()
    const notIndexed = page.getByRole('dialog', { name: '已完成曲目 31' })
    await notIndexed.getByText(/尚未在 NAS 曲库中匹配到可用文件/).waitFor()
    await notIndexed.screenshot({ path: join(screenshots, 'downloads-indexing-detail.png') })
    await notIndexed.getByRole('button', { name: '关闭', exact: true }).click()
    unavailable = true
    await page.getByText('SQMusic 暂时无法连接', { exact: true }).waitFor({timeout:15_000})
    assert.ok(await page.getByText('已完成曲目 31', {exact:true}).isVisible())
    unavailable = false
    await page.getByRole('button',{name:'重试',exact:true}).click()
    await page.getByText('SQMusic 暂时无法连接', {exact:true}).waitFor({state:'hidden'})
    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button',{name:'下载历史',exact:true}).click()
    await page.getByText('SQMusic 下载失败', {exact:true}).click()
    const detail = page.getByRole('dialog',{name:'SQMusic 下载失败',exact:true})
    assert.equal(await detail.getByRole('progressbar').count(), 0)
    await detail.screenshot({path:join(screenshots,'downloads-mobile-task-detail.png')})
    await detail.getByRole('button',{name:'重试下载',exact:true}).click()
    await page.getByText('还没有下载记录', {exact:true}).waitFor()
    assert.equal(retried,1)
  } finally { await browser.close() }
})

test('network artist songs keep per-track NAS markings and albums get their own download buttons', { timeout: 30_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1390, height: 992 }, colorScheme: 'dark' })
    await login(page)
    const { tracks: [local] } = await (await page.request.get(`${origin}/api/v1/library?limit=1`)).json()
    const artist = { id: 'artist-download-fixture', name: '示例乐队' }
    const albums = [
      { id: 'album-download-one', name: '现场录音', artist, trackCount: 2 },
      { id: 'album-download-two', name: '录音室版本', artist, trackCount: 1 },
    ]
    const remote = { id: 'artist-online', source: 'kw', title: '现场演出', artist: artist.name, album: albums[0].name, durationMs: 240_000 }
    const matched = { ...remote, id: 'artist-matched', title: local.title, localTrack: local, localTrackId: local.id }
    const submitted = []
    const jobs = []
    let albumDetails = 0
    await page.route('**/api/v1/online/sources', route => route.fulfill({ json: { sources: [{ id: 'kw', name: '测试音源' }] } }))
    await page.route('**/api/v1/online/entity?*', route => {
      const kind = new URL(route.request().url()).searchParams.get('kind')
      if (kind === 'albums') albumDetails++
      return route.fulfill({ json: { ...artist, albums } })
    })
    await page.route('**/api/v1/online/entity/artist-tracks?*', route =>
      route.fulfill({ json: { tracks: [remote, matched], albumTotal: 2, failedAlbums: 0, resolvedAlbums: 2 } }))
    await page.route(url => url.pathname === '/api/v1/downloads', route => route.fulfill({ json: { downloads: jobs } }))
    await page.route('**/api/v1/online/album-download', route => {
      const payload = route.request().postDataJSON()
      assert.equal(payload.source, 'kw')
      submitted.push(payload.id)
      if (payload.id === albums[0].id) {
        const download = { id: remote.id, source: 'kw', status: 'downloading' }
        jobs.push(download)
        return route.fulfill({ json: { downloads: [download], queuedCount: 1, existingCount: 1, activeCount: 0 } })
      }
      assert.equal(payload.id, albums[1].id)
      const download = { id: matched.id, source: 'kw', status: 'downloaded', trackId: local.id }
      jobs.push(download)
      return route.fulfill({ json: { downloads: [download], queuedCount: 0, existingCount: 1, activeCount: 0 } })
    })

    await page.goto(`${origin}/#/online/kw/artists/${artist.id}`)
    const results = page.getByRole('region', { name: '网络资源', exact: true })
    await results.getByText(remote.title, { exact: true }).waitFor()
    await results.getByText('NAS', { exact: true }).waitFor()
    assert.equal(await results.getByText(/本页 NAS 已收录|只看 NAS/).count(), 0)
    assert.equal(await results.getByRole('button', { name: '下载至 NAS', exact: true }).count(), 1)
    await page.screenshot({ path: join(screenshots, 'online-artist-no-nas-filter.png'), scale: 'css' })

    await page.getByRole('button', { name: '专辑', exact: true }).click()
    await results.getByRole('button', { name: '下载该专辑 · 现场录音' }).waitFor()
    await page.screenshot({ path: join(screenshots, 'online-artist-album-downloads.png'), scale: 'css' })
    assert.equal(albumDetails, 0)
    assert.deepEqual(submitted, [])
    await results.getByRole('button', { name: '下载该专辑 · 现场录音' }).click()
    const queued = results.getByRole('button', { name: '下载中 · 1 首 · 现场录音' })
    await queued.waitFor()
    assert.equal(await queued.isDisabled(), true)
    await assertDownloadSpinner(queued)
    assert.equal(albumDetails, 0)
    assert.deepEqual(submitted, [albums[0].id])

    await page.setViewportSize({ width: 390, height: 844 })
    await page.getByRole('button', { name: '切换为列表', exact: true }).click()
    await results.getByRole('button', { name: '下载该专辑 · 录音室版本' }).click()
    const complete = results.getByRole('button', { name: '已全部收录 · 录音室版本' })
    await complete.waitFor()
    assert.equal(await complete.isDisabled(), true)
    assert.equal(albumDetails, 0)
    assert.deepEqual(submitted, albums.map(album => album.id))
    await page.screenshot({ path: join(screenshots, 'online-artist-album-downloads-mobile.png'), scale: 'css' })
  } finally { await browser.close() }
})

test('mobile track rows preserve position and queue when tapped again', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ ...devices['Pixel 7'], colorScheme: 'dark' })
    await login(page)
    const list = page.getByRole('region', { name: '最近添加' })
    const row = trackRow(page)
    const audio = page.locator('audio')
    const mini = page.getByRole('region', { name: '迷你播放器' })
    await row.locator('.track-title').tap()
    await mini.getByRole('button', { name: '暂停', exact: true }).waitFor()
    await audio.evaluate(element => { element.currentTime = 18 })
    await row.getByRole('button', { name: `播放 ${trackName}`, exact: true }).tap()
    assert.ok(await audio.evaluate(element => element.currentTime >= 18 && !element.paused))
    await mini.getByRole('button', { name: '暂停', exact: true }).tap()
    const pausedAt = await audio.evaluate(element => element.currentTime)
    await row.locator('.track-title').tap()
    assert.deepEqual(await audio.evaluate(element => ({ paused: element.paused, time: element.currentTime })),
      { paused: true, time: pausedAt })
    await mini.getByRole('button', { name: '播放队列', exact: true }).tap()
    const queue = page.getByRole('region', { name: '播放队列' })
    await queue.getByRole('button', { name: `播放 ${trackName}`, exact: true }).tap()
    assert.ok(await queue.getByRole('listitem').count() > 1)
    assert.deepEqual(await audio.evaluate(element => ({ paused: element.paused, time: element.currentTime })),
      { paused: true, time: pausedAt })
    await page.screenshot({ path: join(screenshots, 'mobile-current-track-preserved.png'), scale: 'css' })
    await queue.getByRole('button', { name: '关闭队列', exact: true }).first().tap()
    await page.getByRole('button', { name: '收起播放器' }).tap()
    const other = list.locator('.track-title').filter({ hasNotText: trackName }).first()
    const title = await other.innerText()
    await other.tap()
    await mini.getByText(title, { exact: true }).waitFor()
    await mini.getByRole('button', { name: '暂停', exact: true }).waitFor()
    assert.ok(await audio.evaluate(element => element.currentTime < 5))
    await page.setViewportSize({ width: 844, height: 390 })
    assert.ok(await page.evaluate(() => matchMedia('(pointer: coarse)').matches))
    await audio.evaluate(element => { element.currentTime = 22 })
    await other.tap()
    assert.ok(await audio.evaluate(element => element.currentTime >= 22 && !element.paused))
  } finally {
    await browser.close()
  }
})

test('mobile cover previews two lines and opens synced lyrics at the current position', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ ...devices['Pixel 7'], colorScheme: 'dark', reducedMotion: 'reduce' })
    const timedLines = [
      { timeMs: 5_000, text: '潮汐慢慢退去' },
      { timeMs: 12_000, text: '沿着海岸线向前' },
      { timeMs: 21_000, text: '天边的微光落在海面' },
      { timeMs: 30_000, text: '我们在海风里静静等待' },
    ]
    let lines = timedLines
    await page.route(/\/api\/v1\/tracks\/[^/]+\/lyrics$/, route => route.fulfill({ json: { lines } }))
    await login(page)
    const mini = page.getByRole('region', { name: '迷你播放器' })
    const open = mini.getByRole('button', { name: '打开全屏播放器' })
    const player = page.getByRole('dialog', { name: '正在播放' })
    assert.ok(await open.isDisabled())
    const previous = mini.getByRole('button', { name: '上一首', exact: true })
    const next = mini.getByRole('button', { name: '下一首', exact: true })
    assert.ok(await previous.isDisabled() && await next.isDisabled())
    await mini.tap({ position: { x: 4, y: 4 } })
    assert.equal(await player.count(), 0)

    await trackButton(page).first().tap()
    await next.tap()
    await mini.getByText('夜航', { exact: true }).waitFor()
    await previous.tap()
    await mini.getByText(trackName, { exact: true }).waitFor()
    await mini.getByRole('button', { name: '暂停', exact: true }).tap()
    await mini.getByRole('button', { name: '播放', exact: true }).waitFor()
    assert.equal(await player.count(), 0)
    await assertFullHeightArtwork(mini)
    await assertColumnOrder(mini, ['.dock-title strong', '.dock-title .track-quality'])
    await page.screenshot({ path: join(screenshots, 'mobile-mini-player.png'), scale: 'css' })

    await mini.tap({ position: { x: 4, y: 4 } })
    await player.waitFor()
    const lyrics = player.getByRole('region', { name: '同步歌词' })
    const preview = lyricPreview(player)
    await preview.getByText(timedLines[0].text, { exact: true }).waitFor()
    await preview.getByText(timedLines[1].text, { exact: true }).waitFor()
    const checkCaption = async () => {
      const info = await player.locator('.playing-song').boundingBox()
      const heart = await player.locator('.playing-song-actions button[aria-pressed]').boundingBox()
      assert.ok(heart.width >= 44 && heart.height >= 44 && heart.x > info.x + info.width)
      assert.ok(Math.abs(heart.y + heart.height / 2 - info.y - info.height / 2) <= 1)
      assert.deepEqual(await player.locator('.playing-title .track-badge').allTextContents(), ['NAS', '无损'])
    }
    await checkCaption()
    assert.equal(await lyrics.count(), 0)
    const audio = page.locator('audio')
    await audio.evaluate(element => { element.currentTime = 15 })
    await preview.getByText(timedLines[1].text, { exact: true }).waitFor()
    await preview.getByText(timedLines[2].text, { exact: true }).waitFor()
    assert.equal(await preview.getByText(timedLines[0].text, { exact: true }).count(), 0)
    await page.screenshot({ path: join(screenshots, 'mobile-cover-preview.png'), scale: 'css' })
    await preview.tap()
    await lyrics.getByText(timedLines[0].text).waitFor()
    assert.equal(await audio.evaluate(element => element.currentTime), 15)
    const current = lyrics.locator('[aria-current=true]')
    await current.getByText(timedLines[1].text, { exact: true }).waitFor()
    const lyricStyle = locator => locator.evaluate(n => {
      const { fontSize, fontWeight, color } = getComputedStyle(n)
      return { size: parseFloat(fontSize), weight: Number(fontWeight), color }
    })
    const active = await lyricStyle(current)
    const inactive = await lyricStyle(lyrics.getByRole('button', { name: timedLines[0].text }))
    assert.ok(active.size >= inactive.size * 1.25)
    assert.ok(active.weight >= 700 && inactive.weight === 400)
    assert.notEqual(active.color, inactive.color)
    const controlGap = () => player.locator('.player-controls').evaluate(node => parseFloat(getComputedStyle(node).paddingBottom))
    assert.ok(await controlGap() >= 20)
    await page.screenshot({ path: join(screenshots, 'mobile-synced-lyrics.png'), scale: 'css' })

    await page.setViewportSize({ width: 320, height: 640 })
    await page.evaluate(() => document.documentElement.style.setProperty('--safe-area-inset-bottom', '20px'))
    assert.ok(await controlGap() >= 40)
    await checkCaption()
    assert.equal(await player.evaluate(element => element.scrollWidth <= element.clientWidth), true)
    await lyrics.getByRole('button', { name: timedLines[2].text }).tap()
    await current.getByText(timedLines[2].text, { exact: true }).waitFor()
    assert.equal(await player.getByRole('slider', { name: '播放进度' }).inputValue(), '21000')
    await page.screenshot({ path: join(screenshots, 'mobile-synced-lyrics-320.png'), scale: 'css' })

    await player.getByRole('button', { name: '返回封面' }).tap()
    await preview.getByText(timedLines[2].text, { exact: true }).waitFor()
    assert.equal(await player.getByRole('slider', { name: '播放进度' }).inputValue(), '21000')
    await player.getByRole('button', { name: '收起播放器' }).tap()
    await mini.getByRole('button', { name: '播放队列' }).tap()
    const queue = player.getByRole('region', { name: '播放队列' })
    await queue.waitFor()
    assert.ok((await queue.locator('.queue-cover .cover').first().boundingBox()).width >= 48)
    await page.screenshot({ path: join(screenshots, 'mobile-player-queue-320.png'), scale: 'css' })
    await player.getByRole('button', { name: '收起播放器' }).tap()
    lines = [{ timeMs: 0, text: '无时间轴的歌词', timed: false }]
    await open.focus()
    await open.press('Enter')
    await preview.getByText(lines[0].text, { exact: true }).waitFor()
    await preview.press('Enter')
    const plain = lyrics.getByText(lines[0].text, { exact: true })
    await plain.waitFor()
    assert.equal((await lyricStyle(plain)).weight, 400)
    assert.equal(await lyrics.getByRole('button').count(), 0)
    await page.keyboard.press('Escape')
    await preview.waitFor()
    await player.getByRole('button', { name: '收起播放器' }).tap()
    assert.equal(await open.evaluate(element => element === document.activeElement), true)
    lines = []
    await open.tap()
    await player.getByText('暂无歌词', { exact: true }).first().waitFor()
    await player.getByRole('button', { name: '播放', exact: true }).tap()
    await player.getByRole('button', { name: '暂停', exact: true }).waitFor()
  } finally {
    await browser.close()
  }
})

test('motion keeps the page scroll, audio and dialog focus through quick navigation', { timeout: 30_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1200, height: 550 } })
    await login(page)
    const area = page.locator('.content-wrap')
    const open = page.getByRole('button', { name: '打开播放页' })
    const player = page.getByRole('region', { name: '正在播放', exact: true })
    await trackRow(page).getByRole('button', { name: '播放 海岸线', exact: true }).click()
    await page.getByRole('region', { name: '迷你播放器' }).getByRole('button', { name: '暂停', exact: true }).click()
    const audio = await page.locator('audio').elementHandle()
    await audio.evaluate(element => { element.currentTime = 12 })
    await area.evaluate(element => { element.scrollTop = 100 })
    await page.waitForFunction(() => document.querySelector('.content-wrap').scrollTop > 0)
    const scroll = await area.evaluate(element => element.scrollTop)
    await open.focus()
    await page.keyboard.press('Enter')
    await player.waitFor()
    await page.keyboard.press('Escape')
    await player.waitFor({ state: 'hidden' })
    await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === '打开播放页')
    await open.press('Enter')
    await page.getByRole('region', { name: '迷你播放器' }).getByRole('button', { name: '播放队列' }).click()
    await page.getByRole('region', { name: '播放队列' }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('region', { name: '播放队列' }).waitFor({ state: 'hidden' })
    assert.ok(await player.isVisible())
    await page.keyboard.press('Escape')
    await player.waitFor({ state: 'hidden' })
    assert.equal(await area.evaluate(element => element.scrollTop), scroll)
    assert.ok(await audio.evaluate(element => element.isConnected && element.paused && Math.abs(element.currentTime - 12) < .1))

    await page.getByRole('navigation', { name: '侧栏导航' }).getByRole('link', { name: '曲库' }).click()
    await page.getByRole('heading', { name: '曲库', exact: true }).waitFor()
    await page.goBack()
    await trackRow(page).waitFor()
    await page.waitForFunction(pos => Math.abs(document.querySelector('.content-wrap').scrollTop - pos) <= 1, scroll)
    const newList = page.getByRole('navigation', { name: '侧栏导航' }).getByRole('button', { name: '新建歌单' })
    await newList.press('Enter')
    const modal = page.getByRole('dialog', { name: '新建歌单' })
    await modal.waitFor()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
    assert.ok(await newList.evaluate(element => element === document.activeElement))

    const sampleUser = '动效弹窗测试'
    const added = await page.request.post(origin + '/api/v1/users', { headers: { Origin: origin }, data: { username: sampleUser } })
    assert.equal(added.status(), 201)
    await page.getByRole('navigation', { name: '侧栏导航' }).getByRole('link', { name: '我的' }).click()
    const manage = page.getByRole('button', { name: '管理用户' })
    const users = page.getByRole('dialog', { name: '管理用户' })
    await manage.press('Enter')
    const remove = users.getByRole('listitem').filter({ hasText: sampleUser }).getByRole('button', { name: '删除', exact: true })
    await remove.waitFor()
    await page.setViewportSize({ width: 390, height: 844 })
    await assertCenteredSafeDialog(users, { insetFixture: false })
    await remove.press('Enter')
    const confirm = page.getByRole('dialog', { name: '删除用户' })
    await confirm.waitFor()
    await assertCenteredSafeDialog(confirm, { insetFixture: false })
    await page.keyboard.press('Escape')
    await confirm.waitFor({ state: 'hidden' })
    assert.ok(await users.isVisible())
    assert.ok(await remove.evaluate(element => element === document.activeElement))
    await page.keyboard.press('Escape')
    await users.waitFor({ state: 'hidden' })
    assert.ok(await manage.evaluate(element => element === document.activeElement))
  } finally { await browser.close() }
})

test('mobile player follows and cancels touches, and honors a live motion preference', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ ...devices['Pixel 7'], reducedMotion: 'no-preference' })
    const touch = await page.context().newCDPSession(page)
    const finger = (type, position) => touch.send('Input.dispatchTouchEvent', { type, touchPoints: position ? [position] : [] })
    const frame = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))))
    const mini = page.getByRole('region', { name: '迷你播放器' })
    const player = page.getByRole('dialog', { name: '正在播放' })
    const cover = player.locator('.full-cover')
    const lyrics = player.getByRole('region', { name: '同步歌词' })
    await login(page)
    await trackRow(page).getByRole('button', { name: '播放 海岸线', exact: true }).tap()
    await mini.getByRole('button', { name: '暂停', exact: true }).tap()
    await mini.getByRole('button', { name: '打开全屏播放器' }).tap()
    await lyricPreview(player).tap()
    await lyrics.waitFor()
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.full-cover')).visibility === 'visible' &&
      document.querySelector('.playing-page').getAnimations().every(animation => animation.playState !== 'running'))

    const before = await cover.boundingBox()
    const x = before.x + before.width / 2, y = before.y + before.height / 2
    await finger('touchStart', { x, y })
    await finger('touchMove', { x: x + 24, y })
    await finger('touchMove', { x: x + 48, y })
    await frame()
    const following = await cover.boundingBox()
    assert.ok(Math.abs(following.x - before.x) <= 1, 'horizontal touch keeps the lyrics view in place')
    await finger('touchCancel')
    await page.waitForFunction(previous => Math.abs(document.querySelector('.full-cover').getBoundingClientRect().x - previous) < 1, before.x)
    assert.ok(await lyrics.isVisible())
    await finger('touchStart', { x, y })
    await finger('touchMove', { x: x + 45, y })
    await finger('touchMove', { x: x + 135, y })
    await finger('touchEnd')
    assert.ok(await lyrics.isVisible())
    assert.equal(await player.getByRole('button', { name: '封面', exact: true }).count(), 0)

    // Chromium adjusts touch coordinates near buttons to the nearest control.
    const header = player.locator('.playing-header')
    const closeButton = await player.getByRole('button', { name: '返回封面' }).boundingBox()
    const headerBox = await header.boundingBox()
    const start = { x: headerBox.x + headerBox.width / 2, y: closeButton.y + closeButton.height / 2 }
    const top = await header.evaluate(element => element.getBoundingClientRect().y)
    await finger('touchStart', start)
    await finger('touchMove', { x: start.x, y: start.y + 28 })
    await finger('touchMove', { x: start.x, y: start.y + 52 })
    await frame()
    assert.ok((await header.boundingBox()).y > top + 5, 'player follows the vertical touch before release')
    await finger('touchCancel')
    await page.waitForFunction(previous => Math.abs(document.querySelector('.playing-header').getBoundingClientRect().y - previous) < 1, top)

    // A real touch can end without Chromium synthesizing a click after a drag.
    // Keep the exit alive while CDP delivers the second touch, including under CI load.
    const opener = page.locator('.playback-bar button[aria-label="打开全屏播放器"]')
    const miniBox = await opener.boundingBox()
    const tapPoint = { x: miniBox.x + miniBox.width / 2, y: miniBox.y + miniBox.height / 2 }
    await opener.evaluate(button => {
      document.documentElement.style.setProperty('--motion-player-exit', '750ms')
      const panel = document.querySelector('.playing-page[role="dialog"]')
      window.reopenSample = { touchesDuringExit: 0, opens: 0, clicks: 0 }
      const change = new MutationObserver(records => {
        if (records.some(record => record.oldValue === 'true') && !panel.inert) {
          window.reopenSample.opens++
        }
      })
      change.observe(panel, { attributes: true, attributeFilter: ['aria-hidden'], attributeOldValue: true })
      button.addEventListener('touchstart', () => { if (panel.inert) window.reopenSample.touchesDuringExit++ }, { once: true })
      button.addEventListener('touchend', event => event.preventDefault(), { passive: false, once: true })
      button.addEventListener('click', () => window.reopenSample.clicks++)
    })
    await finger('touchStart', start)
    await finger('touchMove', { x: start.x, y: start.y + 45 })
    await finger('touchMove', { x: start.x, y: start.y + 155 })
    await finger('touchEnd')
    await finger('touchStart', tapPoint)
    await finger('touchEnd')
    await player.waitFor({ timeout: 2500 })
    await frame()
    const reopened = await page.evaluate(() => window.reopenSample)
    assert.equal(reopened.touchesDuringExit, 1)
    assert.equal(reopened.opens, 1, 'a single tap reverses the same closing player exactly once')
    assert.ok(reopened.clicks <= 1, 'native and fallback activation are not both delivered')

    await page.emulateMedia({ reducedMotion: 'reduce' })
    await finger('touchStart', start)
    await finger('touchMove', { x: start.x, y: start.y + 40 })
    await frame()
    assert.ok(Math.abs((await header.boundingBox()).y - top) < 1, 'reduced motion keeps the player still while dragging')
    await finger('touchMove', { x: start.x, y: start.y + 190 })
    await finger('touchEnd')
    await player.waitFor({ state: 'hidden' })
    await mini.getByRole('button', { name: '打开全屏播放器' }).tap()
    await player.waitFor()
    assert.equal(await player.evaluate(element => element.getAnimations({ subtree: true }).some(animation => {
      const effect = animation.effect
      return effect instanceof KeyframeEffect && effect.getComputedTiming().duration > 1 &&
        effect.getKeyframes().some(frame => frame.transform && frame.transform !== 'none')
    })), false)
  } finally { await browser.close() }
})

test('shared cover lands on the final mobile cover when lyrics arrive during expansion', { timeout: 30_000 }, async () => {
  const browser = await chromium.launch()
  try {
    for (const width of [390, 760]) {
      const page = await browser.newPage({ viewport: { width, height: 850 }, hasTouch: width <= 760, reducedMotion: 'no-preference' })
      let allowLyrics
      const lyricsReleased = new Promise(resolve => { allowLyrics = resolve })
      await page.exposeFunction('releaseMotionLyrics', allowLyrics)
      await page.route(/\/api\/v1\/tracks\/[^/]+\/lyrics$/, async route => {
        await lyricsReleased
        await route.fulfill({ json: { lines: [{ timeMs: 0, text: '潮汐慢慢退去' }, { timeMs: 12_000, text: '沿着海岸线向前' }] } })
      })
      await login(page)
      await trackRow(page).getByRole('button', { name: '播放 海岸线', exact: true }).click()
      await page.waitForFunction(() => document.querySelector('.playback-bar .player-cover-anchor img')?.naturalWidth > 0)
      const result = await page.evaluate(async () => {
        // Make room for both the delayed response and several compositor frames on slower hosts.
        document.documentElement.style.setProperty('--motion-player', '800ms')
        const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
        const rect = node => node && { x: node.getBoundingClientRect().x, y: node.getBoundingClientRect().y, width: node.getBoundingClientRect().width }
        document.querySelector('.playback-bar .player-cover-anchor').closest('button').click()
        let first, end, final, released = false, lyricsReady = false
        const started = performance.now()
        while (performance.now() - started < 2400) {
          await frame()
          const ghost = document.querySelector('.player-cover-flight')
          const full = document.querySelector('.playing-page .full-cover')
          if (ghost) {
            first ??= rect(full)
            end = rect(ghost)
            if (!released && performance.now() - started >= 150) {
              released = true
              void window.releaseMotionLyrics()
            }
          } else if (end) {
            lyricsReady = Boolean(document.querySelector('.playing-split .lyric-lines') || document.querySelector('[aria-label="查看完整歌词"]')?.textContent.includes('潮汐慢慢退去'))
            final = rect(full)
            break
          }
        }
        return { first, end, final, lyricsReady }
      })
      allowLyrics()
      assert.ok(result.first && result.end && result.final && result.lyricsReady, 'real artwork flies while lyrics arrive at width ' + width)
      const distance = (a, b) => Math.max(Math.hypot(a.x - b.x, a.y - b.y), Math.abs(a.width - b.width))
      // The initial sample includes the moving sheet's translation during entry.
      assert.ok(Math.abs(result.first.width - result.final.width) <= 2, 'arriving lyrics preserve the cover size at width ' + width)
      assert.ok(distance(result.end, result.final) < 8, 'the cover reaches its visible destination at width ' + width + ': ' + JSON.stringify(result))
      await page.close()
    }
  } finally { await browser.close() }
})

test('closing the mobile player never repaints an opaque player before unmount', { timeout: 20_000 }, async () => {
  const browser = await chromium.launch()
  try {
    for (const options of [devices['Pixel 7'], { ...devices['Pixel 7'], viewport: { width: 760, height: 850 } }]) {
      const page = await browser.newPage({ ...options, reducedMotion: 'no-preference' })
      await login(page)
      await trackRow(page).getByRole('button', { name: '播放 海岸线', exact: true }).click()
      const bar = page.getByRole('region', { name: '迷你播放器' })
      await bar.getByRole('button', { name: '暂停', exact: true }).click()
      await bar.getByRole('button', { name: '打开全屏播放器' }).click()
      const panel = page.getByRole('dialog', { name: '正在播放' })
      await lyricPreview(panel).waitFor()
      await page.waitForFunction(() => !document.querySelector('.player-cover-flight') &&
        getComputedStyle(document.querySelector('.playing-page')).opacity === '1')
      await panel.getByRole('button', { name: '播放队列', exact: true }).click()
      const queue = panel.locator('.touch-queue, .playing-queue-drawer').first()
      await queue.waitFor()
      await queue.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished.catch(() => {}))))
      const { samples, queueStable } = await panel.evaluate(async element => {
        const values = [Number(getComputedStyle(element).opacity)]
        const queue = element.querySelector('.touch-queue, .playing-queue-drawer')
        const cover = element.querySelector('.full-cover')
        const width = cover.getBoundingClientRect().width
        let queueStable = true
        element.querySelector('.playing-close').click()
        // The closing panel becomes inert immediately but may still cover the whole screen.
        while (element.isConnected) {
          await new Promise(resolve => requestAnimationFrame(resolve))
          if (element.isConnected) {
            const opacity = Number(getComputedStyle(element).opacity)
            values.push(opacity)
            if (opacity > .25 && (!queue.isConnected || Math.abs(cover.getBoundingClientRect().width - width) > 2)) queueStable = false
          }
        }
        return { samples: values, queueStable }
      })
      assert.ok(queueStable, 'closing directly from the queue keeps the queue layout through the visible fade')
      assert.ok(samples.some(value => value > .02 && value < .98), 'the player visibly fades out')
      for (let i = 1; i < samples.length; i++) {
        assert.ok(samples[i] <= samples[i - 1] + .02, 'visible player opacity must not rebound: ' + samples.join(', '))
      }
      await page.close()
    }
  } finally { await browser.close() }
})

test('Windows downloads through the shared song menu and reopens saved tracks and playlists offline', { timeout: 45_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1250, height: 820 }, colorScheme: 'light' })
    await page.addInitScript(() => {
      const state = () => JSON.parse(localStorage.getItem('desktop-fixture') || '{"tracks":[],"playlists":[],"pinnedIds":[]}')
      const listeners = new Set()
      function save(data) {
        localStorage.setItem('desktop-fixture', JSON.stringify(data))
        for (const notify of listeners) notify()
      }
      const connection = { revision: 1, active: 'lan', status: 'lan',
        routes: { lan: { url: location.origin, status: 'reachable' }, wan: { url: location.origin, status: 'unknown' } } }
      window.overtoneDesktop = {
        getConnectionState: async () => connection, selectConnection: async () => connection,
        getSessionState: async () => ({ hasSession: true, userId: JSON.parse(localStorage.getItem('mymusic:offline-user') || '{}').id }),
        getAppVersion: async () => ({ versionName: '1.8.0', versionCode: 1 }),
        checkUpdate: async () => ({ versionName: '1.8.1', versionCode: 2, publishedAt: '2026-12-10', sha256: 'a'.repeat(64), notes: '测试更新' }),
        installUpdate: async code => { localStorage.setItem('desktop-installed', String(code)) },
        openLocalFolder: async (...args) => {
          if (args.length) throw Error('The desktop bridge resolves the local directory')
          localStorage.setItem('opened-folder', String(Number(localStorage.getItem('opened-folder')) + 1))
        },
        listOffline: async () => ({ ...state(), storagePath: 'C:\\MusicTest\\offline\\account', usedBytes: 256, limitBytes: 2 * 1024 ** 3, limitGb: 2, playingOffline: false, pending: [] }),
        saveTrack: async id => {
          const response = await fetch('/api/v1/tracks/' + encodeURIComponent(id))
          if (!response.ok) throw Error('Fixture track unavailable')
          const track = await response.json()
          const current = state()
          save({ ...current, pinnedIds: [...new Set([...current.pinnedIds, id])],
            tracks: [...current.tracks.filter(item => item.id !== id), { ...track, offline: true }] })
        },
        syncPlaylists: async () => {}, protect: async () => {}, trackFinished: async () => {},
        onOfflineChanged: fn => { listeners.add(fn); return () => listeners.delete(fn) },
      }
    })
    await login(page)
    assert.equal(await page.locator('html.windows-shell').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(16, 16, 18)')
    await page.screenshot({ path: join(screenshots, 'windows-default-black.png') })
    const side = page.getByRole('navigation', { name: '侧栏导航' })
    assert.equal(await side.getByRole('link', { name: 'NAS 下载', exact: true }).count(), 0)
    await side.getByRole('link', { name: '本地', exact: true }).click()
    await page.getByText('C:\\MusicTest\\offline\\account', { exact: true }).waitFor()
    await page.getByRole('heading', { name: '本地', exact: true }).waitFor()
    await side.getByRole('link', { name: '本地', exact: true }).locator('svg.lucide-hard-drive').waitFor()
    const openFolder = page.getByRole('button', { name: '打开文件夹', exact: true })
    await openFolder.click()
    await page.waitForFunction(() => localStorage.getItem('opened-folder') === '1')
    const response = await page.request.get(origin + '/api/v1/library')
    const [track, legacyTrack] = (await response.json()).tracks
    assert.ok(legacyTrack)
    const playlist = await (await page.request.post(origin + '/api/v1/playlists', {
      headers: { Origin: origin }, data: { name: '离线验收', trackId: legacyTrack.id },
    })).json()
    // Seed a playlist saved before the standalone device-save button was removed.
    await page.evaluate(({ playlist, legacyTrack }) => {
      localStorage.setItem('desktop-fixture', JSON.stringify({ tracks: [{ ...legacyTrack, offline: true }], playlists: [playlist], pinnedIds: [] }))
    }, { playlist, legacyTrack })
    await page.goto(origin + '/#/playlists/' + playlist.id)
    const playTrack = page.locator('.collection-owned .collection-track').getByRole('button', { name: '播放 ' + legacyTrack.title, exact: true })
    await playTrack.waitFor()
    assert.equal(await page.getByRole('button', { name: '保存到此电脑', exact: true }).count(), 0)
    await playTrack.click({ button: 'right' })
    const playlistMenu = page.getByRole('menu', { name: `${legacyTrack.title} 更多操作`, exact: true })
    assert.deepEqual(await menuItemTexts(playlistMenu), [...deviceSongActions, '从歌单移除'])
    assert.equal(await playlistMenu.getByRole('menuitem', { name: '下载至本设备', exact: true }).isEnabled(), true)
    await page.keyboard.press('Escape')
    await playTrack.click()
    await page.setViewportSize({ width: 1024, height: 680 })
    const dock = page.getByRole('region', { name: '迷你播放器' })
    assert.equal(await dock.getByRole('button', { name: /^(歌词|正在播放页面)$/ }).count(), 0)
    await dock.getByRole('button', { name: legacyTrack.title, exact: true }).click()
    const player = page.getByRole('region', { name: '正在播放', exact: true })
    await player.getByRole('heading', { name: legacyTrack.title, exact: true }).waitFor()
    const [navBounds, artBounds, footerBounds] = await Promise.all([
      side.boundingBox(), player.locator('.full-cover').boundingBox(), dock.boundingBox(),
    ])
    assert.ok(navBounds.x + navBounds.width <= artBounds.x && artBounds.y + artBounds.height <= footerBounds.y)
    await dock.getByRole('button', { name: '播放队列' }).click()
    const queue = page.getByRole('region', { name: '播放队列', exact: true })
    await checkQueueHeader(page, queue, true)
    await page.screenshot({ path: join(screenshots, 'windows-queue-minimum.png') })
    await page.setViewportSize({ width: 1260, height: 834 })
    await checkQueueHeader(page, queue, true)
    await page.getByRole('button', { name: '关闭队列' }).click()
    await page.getByRole('button', { name: '返回上一页' }).click()
    await player.waitFor({ state: 'hidden' })
    await side.getByRole('link', { name: '首页', exact: true }).click()
    await page.getByRole('region', { name: '最近添加' }).getByRole('button', { name: `${track.title} 更多操作`, exact: true }).click()
    const menu = page.getByRole('menu', { name: `${track.title} 更多操作`, exact: true })
    assert.deepEqual(await menuItemTexts(menu), deviceSongActions)
    assert.equal(await menu.getByRole('menuitem', { name: '保存到此电脑', exact: true }).count(), 0)
    await menu.getByRole('menuitem', { name: '下载至本设备', exact: true }).click()
    await page.getByRole('status').filter({ hasText: /^已加入本设备下载队列$/ }).waitFor()
    await page.waitForFunction(id => JSON.parse(localStorage.getItem('desktop-fixture')).pinnedIds.includes(id), track.id)

    const remote = { id: 'device-download-remote', source: 'kw', title: '未收录的网络曲目', artist: '验收艺人', durationMs: 180_000 }
    await page.route('**/api/v1/online/sources', route => route.fulfill({ json: { sources: [{ id: 'kw', name: '测试音源' }] } }))
    await page.route('**/api/v1/online/search?*', route => route.fulfill({ json: { tracks: [remote], total: 1 } }))
    let remoteJob
    await page.route(url => url.pathname === '/api/v1/downloads', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { downloads: remoteJob ? [remoteJob] : [] } })
      const payload = route.request().postDataJSON()
      assert.deepEqual(payload, { id: remote.id, source: remote.source })
      remoteJob = { ...payload, status: 'downloading', queued: true }
      return route.fulfill({ json: remoteJob })
    })
    await page.goto(origin + '/#/search?' + new URLSearchParams({ q: remote.title, scope: 'network' }))
    const remoteMenuLabel = `${remote.title} 更多操作`
    await page.getByRole('region', { name: '网络资源', exact: true }).getByRole('button', { name: remoteMenuLabel, exact: true }).click()
    const remoteSave = page.getByRole('menu', { name: remoteMenuLabel, exact: true })
      .getByRole('menuitem', { name: '下载至本设备', exact: true })
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/v1/downloads' && response.request().method() === 'POST'),
      remoteSave.click(),
    ])
    assert.equal(await page.getByRole('dialog', { name: '下载歌曲', exact: true }).count(), 0)
    await page.goto(origin + '/#/me')
    const update = page.getByRole('region', { name: '应用更新' })
    await update.getByRole('button', { name: '检查更新' }).click()
    await update.getByRole('button', { name: '安装更新' }).click()
    await page.waitForFunction(() => localStorage.getItem('desktop-installed') === '2')
    await page.route('**/api/v1/auth/session', route => route.abort())
    await page.reload()
    await page.getByRole('link', { name: '本地', exact: true }).last().click()
    await page.getByText('C:\\MusicTest\\offline\\account', { exact: true }).waitFor()
    await openFolder.click()
    await page.waitForFunction(() => localStorage.getItem('opened-folder') === '2')
    await page.getByRole('button', { name: '播放 ' + track.title, exact: true }).waitFor()
    await page.getByText('管理手动保存 · 1 首').waitFor()
    await page.getByRole('button', { name: `${track.title} 更多操作`, exact: true }).click()
    await assertDeviceDownloadUnavailable(menu, '已在本设备')
    await page.keyboard.press('Escape')
    await page.getByRole('combobox', { name: '本地歌单' }).selectOption(playlist.id)
    await page.getByText('1 / 1 首已保存').waitFor()
    await page.getByRole('button', { name: '播放 ' + legacyTrack.title, exact: true }).waitFor()
    await page.screenshot({ path: join(screenshots, 'windows-offline-bridge.png') })
  } finally { await browser.close() }
})

test('desktop lyrics distinguish sung words, upcoming words, and untimed fallback', { timeout: 45_000 }, async () => {
  await mkdir(screenshots, { recursive: true })
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage({ viewport: { width: 1240, height: 820 }, reducedMotion: 'reduce' })
    const lines = [
      { timeMs: 0, text: '远处的潮声慢慢退去' },
      { timeMs: 2500, text: '晚风从肩头经过' },
      { timeMs: 5500, text: '微光落在海面' },
      { timeMs: 9000, text: '沿着海岸线向前', words: [
        { timeMs: 9000, text: '沿着' },
        { timeMs: 9600, text: '海岸线' },
        { timeMs: 10_900, text: '向前' },
      ] },
      { timeMs: 14_000, text: '等天边亮起第一束光' },
      { timeMs: 17_000, text: '我们听见远处的回响' },
      { timeMs: 20_000, text: '往海风吹来的地方' },
    ]
    await page.route(/\/api\/v1\/tracks\/[^/?]+\/lyrics(?:\?|$)/, route => route.fulfill({ json: { lines } }))
    await login(page)
    const bar = page.getByRole('region', { name: '迷你播放器' })
    const player = page.getByRole('region', { name: '正在播放', exact: true })
    const lyrics = player.getByRole('region', { name: '同步歌词' })
    const current = lyrics.locator('.lyric-current')
    await trackButton(page).first().click()
    await bar.getByRole('button', { name: '暂停', exact: true }).click()
    await bar.getByRole('button', { name: '打开播放页', exact: true }).click()
    const seek = async seconds => page.locator('audio').evaluate((el, time) => { el.currentTime = time }, seconds)
    const color = locator => locator.evaluate(el => getComputedStyle(el).color)
    async function expectWords(sung, pending) {
      await page.waitForFunction(expected => {
        const words = cls => [...document.querySelectorAll('.lyric-current .' + cls)].map(el => el.textContent).join('')
        return words('lyric-word-sung') === expected[0] && words('lyric-word-pending') === expected[1]
      }, [sung, pending])
    }
    const next = lyrics.getByRole('button', { name: '等天边亮起第一束光' })
    const prev = lyrics.getByRole('button', { name: '微光落在海面' })
    await next.waitFor()
    await seek(10.2)
    await expectWords('沿着海岸线', '向前')
    const lead = current.locator('.lyric-word-sung').first()
    const tail = current.locator('.lyric-word-pending')
    assert.equal(await color(lead), 'rgb(242, 242, 244)')
    assert.equal(await color(tail), 'rgb(146, 146, 151)')
    assert.equal(await color(tail), await color(next))
    assert.equal(await color(tail), await color(prev))
    await next.hover()
    assert.equal(await color(next), await color(tail))
    await page.mouse.move(4, 80)
    await page.screenshot({ path: join(screenshots, 'lyrics-word-dark.png'), animations: 'disabled' })
    await seek(11.2)
    await expectWords('沿着海岸线向前', '')
    await seek(9.2)
    await expectWords('沿着', '海岸线向前')
    await seek(14.5)
    await page.waitForFunction(() => document.querySelector('.lyric-current')?.textContent === '等天边亮起第一束光')
    assert.equal(await current.locator('.lyric-word-sung, .lyric-word-pending').count(), 0)
    assert.equal(await color(current), 'rgb(242, 242, 244)')
    await page.locator('.app-header .theme-toggle').click()
    assert.equal(await page.locator('html').getAttribute('data-theme'), 'light')
    await seek(10.2)
    await expectWords('沿着海岸线', '向前')
    assert.equal(await color(lead), 'rgb(30, 30, 32)')
    assert.equal(await color(tail), 'rgb(92, 92, 91)')
    assert.equal(await color(tail), await color(next))
    await page.mouse.move(4, 80)
    await page.screenshot({ path: join(screenshots, 'lyrics-word-light.png'), animations: 'disabled' })
  } finally { await browser.close() }
})
