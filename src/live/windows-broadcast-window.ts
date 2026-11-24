import type { Page } from 'playwright-core'
import { launchWebView2 } from './webview2-broadcast-window.ts'

export async function launchWindowsBroadcastWindow(
  root: string, url: URL, signal: AbortSignal, onClose: () => void,
): Promise<() => Promise<void>> {
  let chromeError: unknown
  if (process.env.DAFEIYU_BROADCAST_BACKEND !== 'webview2') {
    try {
      return await launchChromeBroadcastWindow(url, signal, onClose)
    } catch (error) {
      signal.throwIfAborted()
      chromeError = error
    }
  }
  try {
    return await launchWebView2(root, url, signal, onClose)
  } catch (error) {
    signal.throwIfAborted()
    throw new Error('无法打开独立播出窗口，请检查 Chrome、插件安装和 Microsoft Edge WebView2 Runtime', {
      cause: new AggregateError(chromeError ? [chromeError, error] : [error]),
    })
  }
}

async function launchChromeBroadcastWindow(
  url: URL, signal: AbortSignal, onClose: () => void,
): Promise<() => Promise<void>> {
  signal.throwIfAborted()
  const { chromium } = await import('playwright-core')
  const context = await chromium.launchPersistentContext('', {
    channel: 'chrome', headless: false, chromiumSandbox: true, viewport: null, acceptDownloads: false,
    // Send the private stage URL over the debugging pipe after opening the app window.
    ignoreDefaultArgs: ['about:blank', '--enable-automation'],
    args: ['--app=about:blank'],
    timeout: 8_000,
  })
  let ready = false
  let closed = false
  const ended = () => {
    if (closed) return
    closed = true
    if (ready) onClose()
  }
  const close = () => { void context.close().catch(() => {}) }
  signal.addEventListener('abort', close, { once: true })
  context.once('close', () => {
    signal.removeEventListener('abort', close)
    ended()
  })
  try {
    signal.throwIfAborted()
    const page = context.pages()[0] ?? await context.waitForEvent('page', { timeout: 5_000 })
    page.once('close', ended)
    page.once('crash', ended)
    await page.route('**/*', async (route) => {
      const request = route.request()
      if (request.isNavigationRequest() && request.url() !== url.href) await route.abort()
      else await route.continue()
    })
    const cdp = await context.newCDPSession(page)
    const { windowId } = await cdp.send('Browser.getWindowForTarget')
    const resize = async (layout: string) => {
      const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId })
      if (bounds.windowState !== 'normal') {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      }
      await cdp.send('Browser.setWindowBounds', { windowId, bounds: await stageBounds(page, layout) })
    }
    await resize(url.searchParams.get('layout') ?? 'portrait')
    await page.exposeFunction('dafeiyuStageLayout', (layout: unknown) => {
      if (layout === 'portrait' || layout === 'landscape') return resize(layout).catch(() => {})
    })
    const response = await page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 5_000 })
    if (!response?.ok()) throw new Error('无法加载独立播出画面')
    await page.locator('.dfy-output-window').waitFor({ timeout: 5_000 })
    signal.throwIfAborted()
    if (closed) throw new Error('Chrome 播出窗口已关闭')
    ready = true
    return async () => {
      const { bounds } = await cdp.send('Browser.getWindowBounds', { windowId })
      if (bounds.windowState === 'minimized') {
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
      }
      await page.bringToFront()
    }
  } catch (error) {
    await context.close().catch(() => {})
    throw error
  }
}

async function stageBounds(page: Page, layout: string) {
  const { left, top, availWidth, availHeight, chromeWidth, chromeHeight } = await page.evaluate(`() => ({
    left: screen.availLeft, top: screen.availTop, availWidth: screen.availWidth, availHeight: screen.availHeight,
    chromeWidth: Math.max(0, outerWidth - innerWidth), chromeHeight: Math.max(0, outerHeight - innerHeight),
  })`) as { left: number; top: number; availWidth: number; availHeight: number; chromeWidth: number; chromeHeight: number }
  const [width, height] = layout === 'landscape' ? [16, 9] as const : [9, 16] as const
  const scale = Math.max(1, Math.floor(Math.min(80,
    (availWidth - chromeWidth - 16) / width, (availHeight - chromeHeight - 16) / height)))
  const outerWidth = width * scale + chromeWidth
  return { left: left + availWidth - outerWidth - 8, top: top + 8, width: outerWidth, height: height * scale + chromeHeight }
}
