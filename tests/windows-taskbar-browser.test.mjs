import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.MYMUSIC_PLAYWRIGHT || 'playwright')
const origin = process.env.MYMUSIC_ORIGIN

test('Windows dock toggle and independent mini player share the same playback and favorite state', { timeout: 35_000 }, async () => {
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, colorScheme: 'dark', deviceScaleFactor: 2 })
    // Test the shipped renderers with the Electron IPC surface simulated across pages.
    await context.addInitScript(() => {
      const channel = new BroadcastChannel('test-taskbar-player')
      function on(name, callback) {
        const listener = event => { if (event.data.name === name) callback(...event.data.args) }
        channel.addEventListener('message', listener)
        return () => channel.removeEventListener('message', listener)
      }
      if (new URLSearchParams(location.search).has('test-mini')) {
        window.overtoneMiniPlayer = {
          getState: async () => JSON.parse(localStorage.getItem('test-mini-state') ?? 'null'), onState: callback => on('state', callback),
          command: async (...args) => channel.postMessage({ name: 'command', args }),
          drag: async phase => channel.postMessage({ name: 'drag', args: [phase] }),
        }
      } else {
        const listeners = new Set()
        const placementListeners = new Set()
        let visible = false
        function setVisible(value) {
          visible = value
          listeners.forEach(listener => listener(value))
          placementListeners.forEach(listener => listener(value))
          return value
        }
        window.testGripMoves = []
        on('drag', phase => window.testGripMoves.push(phase))
        window.overtoneDesktop = {
          getConnectionState: async () => ({ revision: 1, active: 'lan', status: 'lan',
            routes: { lan: { url: location.origin, status: 'reachable' }, wan: { url: location.origin, status: 'unknown' } } }),
          syncPlaylists: async () => {}, trackFinished: async () => {}, protect: async () => {},
          taskbar: {
            getVisible: async () => visible, setVisible: async value => setVisible(value),
            onVisibility: listener => { listeners.add(listener); return () => listeners.delete(listener) },
            getPlacement: async () => visible,
            onPlacement: listener => { placementListeners.add(listener); return () => placementListeners.delete(listener) },
            publish: async state => { localStorage.setItem('test-mini-state', JSON.stringify(state)); channel.postMessage({ name: 'state', args: [state] }) },
            onCommand: callback => on('command', (action, key) => {
              if (action === 'restore') window.testMainRestored = true
              else callback(action, key)
            }),
          },
        }
      }
    })
    const main = await context.newPage()
    await main.goto(origin)
    await main.getByLabel('用户名', { exact: true }).fill('admin')
    await main.getByRole('button', { name: '登录', exact: true }).click()
    const bar = main.locator('.playback-bar')
    const toggle = bar.getByRole('button', { name: '任务栏迷你播放器', exact: true })
    const queue = bar.locator('.bar-extras').getByRole('button', { name: '播放队列', exact: true })
    await toggle.waitFor()
    const [toggleBounds, queueBounds] = await Promise.all([toggle.boundingBox(), queue.boundingBox()])
    assert.ok(queueBounds.x - toggleBounds.x - toggleBounds.width <= 8)
    assert.ok(queueBounds.x >= toggleBounds.x + toggleBounds.width)
    assert.equal(toggleBounds.y, queueBounds.y)
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false')
    await toggle.click()
    await bar.getByRole('button', { name: '任务栏迷你播放器', pressed: true }).waitFor()

    const mini = await context.newPage()
    await mini.setViewportSize({ width: 388, height: 40 })
    await mini.goto(origin + '/?test-mini=1')
    const strip = mini.getByRole('region', { name: '任务栏迷你播放器' })
    await strip.getByText('未在播放', { exact: true }).waitFor()
    assert.equal(await strip.getByRole('button', { name: '播放', exact: true }).isDisabled(), true)
    assert.equal(await mini.locator('audio').count(), 0)
    assert.equal(await strip.getByRole('button', { name: '隐藏任务栏迷你播放器' }).count(), 0)
    const gripRect = await strip.getByRole('button', { name: '移动迷你播放器' }).boundingBox()
    const favoriteRect = await strip.getByRole('button', { name: '收藏', exact: true }).boundingBox()
    const coverRect = await strip.getByRole('button', { name: '打开 overtone 主窗口' }).boundingBox()
    assert.ok(gripRect.x + gripRect.width <= favoriteRect.x)
    assert.ok(favoriteRect.x + favoriteRect.width <= coverRect.x)
    assert.equal(await strip.evaluate(el => el.getBoundingClientRect().width), 388)

    const song = main.getByRole('region', { name: '最近添加' }).getByRole('button', { name: '播放 海岸线', exact: true })
    await song.click()
    await strip.getByText('海岸线', { exact: true }).waitFor()
    await strip.getByText('NAS', { exact: true }).waitFor()
    await strip.getByText('无损', { exact: true }).waitFor()
    const dragCanceled = element => !element.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true }))
    const artworkOnMain = main.getByRole('region', { name: '最近添加' }).locator('.track-row img').first()
    await artworkOnMain.waitFor({ state: 'visible' })
    assert.equal(await artworkOnMain.evaluate(dragCanceled), true)
    assert.equal(await main.locator('a[href]').first().evaluate(dragCanceled), true)
    const cover = strip.getByRole('button', { name: '打开 overtone 主窗口' })
    const artwork = cover.locator('img')
    await artwork.waitFor({ state: 'visible' })
    assert.equal(await artwork.evaluate(node => node.draggable), false)
    assert.equal(await artwork.evaluate(node => node.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true }))), false)
    assert.equal(await strip.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)')
    const expand = cover.locator('.taskbar-mini-expand')
    assert.equal(await expand.evaluate(node => getComputedStyle(node).opacity), '0')
    await cover.hover()
    assert.equal(await expand.evaluate(node => getComputedStyle(node).opacity), '1')
    await cover.click()
    await main.waitForFunction(() => window.testMainRestored)
    assert.deepEqual(await main.evaluate(() => window.testGripMoves), [])
    const grip = await strip.getByRole('button', { name: '移动迷你播放器' }).boundingBox()
    await mini.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
    await mini.mouse.down()
    await mini.mouse.move(grip.x + 50, grip.y + grip.height / 2, { steps: 4 })
    await mini.mouse.up()
    await main.waitForFunction(() => window.testGripMoves.includes('end'))
    const moves = await main.evaluate(() => window.testGripMoves)
    assert.equal(moves[0], 'start')
    assert.ok(moves.includes('move'))
    assert.equal(moves.at(-1), 'end')
    await strip.getByRole('button', { name: '暂停', exact: true }).click()
    await main.waitForFunction(() => document.querySelector('audio')?.paused)
    if (process.env.MYMUSIC_SCREENSHOTS) {
      await mkdir(process.env.MYMUSIC_SCREENSHOTS, { recursive: true })
      await mini.locator('img').evaluate(img => img.decode())
      await cover.hover()
      await mini.screenshot({ path: join(process.env.MYMUSIC_SCREENSHOTS, 'windows-taskbar-cover-hover.png'), omitBackground: true })
      await mini.mouse.move(130, 35)
      await mini.screenshot({ path: join(process.env.MYMUSIC_SCREENSHOTS, 'windows-taskbar-mini.png'), omitBackground: true })
      await mini.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
      await mini.mouse.down()
      await mini.screenshot({ path: join(process.env.MYMUSIC_SCREENSHOTS, 'windows-taskbar-dragging.png'), omitBackground: true })
      await mini.mouse.up()
      await mini.mouse.move(130, 35)
      await mini.screenshot({ path: join(process.env.MYMUSIC_SCREENSHOTS, 'windows-taskbar-docked.png'), omitBackground: true })
      await main.screenshot({ path: join(process.env.MYMUSIC_SCREENSHOTS, 'windows-taskbar-toggle.png') })
    }
    await strip.getByRole('button', { name: '播放', exact: true }).click()
    await main.waitForFunction(() => document.querySelector('audio')?.paused === false)
    await strip.getByRole('button', { name: '下一首', exact: true }).click()
    await strip.getByText('夜航', { exact: true }).waitFor()
    await strip.getByRole('button', { name: '上一首', exact: true }).click()
    await strip.getByText('海岸线', { exact: true }).waitFor()

    const previous = await strip.getByRole('button', { name: '收藏', exact: true }).getAttribute('aria-pressed') === 'true'
    await strip.getByRole('button', { name: '收藏', exact: true }).click()
    await bar.getByRole('button', { name: previous ? '收藏' : '取消收藏', exact: true, pressed: !previous }).waitFor()
    await main.getByText(previous ? '已取消收藏' : '已收藏', { exact: true }).waitFor()
    if (!previous && process.env.MYMUSIC_SCREENSHOTS) {
      await mini.mouse.move(150, 38)
      await strip.getByRole('button', { name: '收藏', exact: true, pressed: true }).waitFor()
      await mini.screenshot({ path: join(process.env.MYMUSIC_SCREENSHOTS, 'windows-taskbar-mini-favorite.png'), omitBackground: true })
    }
    await strip.getByRole('button', { name: '收藏', exact: true, pressed: !previous }).click()
    await bar.getByRole('button', { name: previous ? '取消收藏' : '收藏', exact: true, pressed: previous }).waitFor()

    await queue.click()
    const queueRows = main.locator('.queue-drawer .queue-list > li')
    await queueRows.nth(2).waitFor()
    assert.equal(await queueRows.getByRole('button', { name: /^(上移|下移|拖动调整队列)$/ }).count(), 0)
    assert.equal(await queueRows.locator('[draggable="true"]').count(), 0)
    const titles = await queueRows.locator('.queue-song-details strong').allTextContents()
    await queueRows.last().getByRole('button', { name: '移出队列', exact: true }).click()
    assert.deepEqual(await queueRows.locator('.queue-song-details strong').allTextContents(), titles.slice(0, -1))

    for (const details of [{ mediaSource: 'network', lossless: false, label: '网络' }, { mediaSource: 'local', lossless: true, label: '本地' }]) {
      await main.evaluate(({ mediaSource, lossless }) => {
        const current = JSON.parse(localStorage.getItem('test-mini-state'))
        return window.overtoneDesktop.taskbar.publish({ ...current, mediaSource, lossless })
      }, details)
      await strip.getByText(details.label, { exact: true }).waitFor()
      assert.equal(await strip.getByText('无损', { exact: true }).count(), details.lossless ? 1 : 0)
      assert.equal(await strip.getByText('NAS', { exact: true }).count(), 0)
    }

    await mini.keyboard.press('Escape')
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true')
    await toggle.click()
    await bar.getByRole('button', { name: '任务栏迷你播放器', pressed: false }).waitFor()
    assert.equal(await main.locator('audio').count(), 1)
  } finally { await browser.close() }
})
