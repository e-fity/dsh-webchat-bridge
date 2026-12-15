/**
 * Browser lifecycle: make sure a dedicated Chrome/Edge instance is listening on
 * the CDP port and hand out page connections.
 *
 * The browser keeps its own profile directory, so the user signs in to each chat
 * site once and those sessions survive plugin restarts. It is not the user's
 * everyday browser profile, which Chrome would lock against a second instance.
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Connection, browserVersion, listTargets, newTarget } from './cdp.js'
import { hideFromTaskbar } from './win.js'

const CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
]

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Move the dedicated browser's window back on screen (it normally lives at
 * -32000,-32000 so it stays invisible). Used by `webchat_open` so the user can
 * see the pages and sign in.
 *
 * @param {Record<string, any>} settings resolved plugin settings.
 * @returns {Promise<boolean>} whether a window was moved.
 */
export async function showWindow(settings) {
  const info = await browserVersion(settings.port, 2500)
  const targets = await listTargets(settings.port, 4000)
  const page = targets.find((target) => target.type === 'page')
  if (page === undefined) return false
  const conn = await Connection.open(info.webSocketDebuggerUrl, 6000)
  try {
    const { windowId } = await conn.send('Browser.getWindowForTarget', { targetId: page.id }, 5000)
    await conn.send(
      'Browser.setWindowBounds',
      { windowId, bounds: { left: 60, top: 40, width: 1320, height: 940, windowState: 'normal' } },
      5000,
    )
    return true
  } finally {
    conn.close()
  }
}

const decoratedPids = new Set()

/**
 * On Windows, drop the browser window's taskbar button (and its hover preview)
 * while keeping the window rendering off-screen, so chat pages keep streaming
 * but the bridge stays invisible. Best effort, cached per browser process.
 *
 * @param {Record<string, any>} settings
 * @param {{ webSocketDebuggerUrl?: string }} info browser version record.
 */
async function decorateTaskbar(settings, info) {
  if (process.platform !== 'win32' || typeof info?.webSocketDebuggerUrl !== 'string') return
  let conn
  try {
    conn = await Connection.open(info.webSocketDebuggerUrl, 4000)
    const infoResult = await conn.send('SystemInfo.getProcessInfo', {}, 4000)
    const pid = Array.isArray(infoResult?.processInfo)
      ? infoResult.processInfo.find((entry) => entry?.type === 'browser')?.id
      : undefined
    if (typeof pid !== 'number' || decoratedPids.has(pid)) return
    if (await hideFromTaskbar(pid)) decoratedPids.add(pid)
  } catch {
    // Cosmetic only: never block the bridge on taskbar decoration.
  } finally {
    conn?.close()
  }
}

/** Default dedicated profile directory. */
export function defaultProfileDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'webchat-chrome')
}

/**
 * Pick the browser executable.
 *
 * @param {string | undefined} configured explicit path from config.
 * @returns {string}
 */
export function resolveExecutable(configured) {
  if (typeof configured === 'string' && configured.length > 0) {
    if (existsSync(configured)) return configured
    throw new Error(`Configured chromePath does not exist: ${configured}`)
  }
  for (const candidate of CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error('No Chrome or Edge executable found; set chromePath in the webchat bridge config')
}

/**
 * Return the browser's CDP version record, starting the browser when needed.
 *
 * @param {Record<string, any>} settings resolved plugin settings.
 * @returns {Promise<{ Browser?: string, webSocketDebuggerUrl?: string, started: boolean }>}
 */
export async function ensureBrowser(settings) {
  try {
    const info = await browserVersion(settings.port, 1500)
    await decorateTaskbar(settings, info)
    return { ...info, started: false }
  } catch {
    // Not running (or not ours yet): start it.
  }

  const executable = resolveExecutable(settings.chromePath)
  const profileDir = settings.profileDir || defaultProfileDir()
  mkdirSync(profileDir, { recursive: true })
  const args = [
    `--remote-debugging-port=${settings.port}`,
    `--user-data-dir=${profileDir}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-session-crashed-bubble',
    '--use-mock-keychain',
    // Chat pages stall their SSE stream / React updates while the tab is
    // hidden, which makes long asks time out. Keep the tab rendering.
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--window-size=1320,940',
    `--window-position=${settings.windowPosition ?? (settings.headless ? '0,0' : '-32000,-32000')}`,
    ...(settings.headless ? ['--headless=new'] : []),
    'about:blank',
  ]
  const child = spawn(executable, args, { detached: true, stdio: 'ignore', windowsHide: false })
  child.unref()

  const deadline = Date.now() + (settings.launchTimeoutMs ?? 25000)
  let lastError
  while (Date.now() < deadline) {
    try {
      const info = await browserVersion(settings.port, 1200)
      await decorateTaskbar(settings, info)
      return { ...info, started: true }
    } catch (error) {
      lastError = error
      await sleep(350)
    }
  }
  throw new Error(`Chrome did not open its debugging port ${settings.port} in time: ${lastError?.message ?? 'timeout'}`)
}

/**
 * Find the tab for one site without opening anything.
 *
 * @param {Record<string, any>} settings
 * @param {{ url: string }} site
 * @returns {Promise<{ id: string, url: string, webSocketDebuggerUrl: string, title?: string } | undefined>}
 */
export async function findSiteTarget(settings, site) {
  const parsed = new URL(site.url)
  // Opaque origins (file:, data:) report "null"; fall back to the full URL prefix.
  const prefix = parsed.origin === 'null' ? parsed.href : parsed.origin
  const targets = await listTargets(settings.port)
  return targets.find((candidate) =>
    candidate.type === 'page'
    && typeof candidate.url === 'string'
    && candidate.url.startsWith(prefix)
    && !candidate.url.startsWith('devtools://'))
}

/** Count attachment previews (`blob:` images) currently rendered on the page. */
export async function attachmentCount(conn) {
  const result = await conn.send('Runtime.evaluate', {
    expression: `document.querySelectorAll('img[src^="blob:"]').length`,
    returnByValue: true,
  }, 8000).catch(() => undefined)
  return Number(result?.result?.value ?? 0)
}

/**
 * Hand local image files to the page's hidden file input and wait until the
 * composer shows an attachment preview. This is how a chat UI accepts an image
 * that the harness received as an attachment.
 *
 * @param {import('./cdp.js').Connection} conn page connection.
 * @param {string[]} files absolute paths of the images to attach.
 */
export async function attachFiles(conn, files) {
  const list = (Array.isArray(files) ? files : []).filter((file) => typeof file === 'string' && file.length > 0)
  if (list.length === 0) return
  const before = await attachmentCount(conn)
  const handle = await conn.send('Runtime.evaluate', {
    expression: `document.querySelector('input[type=file]')`,
    returnByValue: false,
  }, 8000)
  const objectId = handle?.result?.objectId
  if (objectId === undefined) {
    throw new Error('这个网页的输入区没有暴露文件上传控件（input[type=file]），暂时无法附上图片。')
  }
  await conn.send('DOM.enable')
  await conn.send('DOM.setFileInputFiles', { files: list, objectId })
  const deadline = Date.now() + 90000
  while (Date.now() < deadline) {
    await sleep(400)
    if (await attachmentCount(conn) > before) {
      // Give the site's own upload progress a moment to settle.
      await sleep(1500)
      return
    }
  }
  throw new Error('图片已交给网页，但 90 秒内没有出现附件预览；可能上传被拒绝或网页结构变了。')
}

/**
 * Find or open the tab for one site and connect to it. With `create: false`
 * this only attaches to an already open tab and returns `conn: undefined`
 * when the site is not open yet.
 *
 * @param {Record<string, any>} settings
 * @param {import('./sites.js').SiteProfile & { url: string }} site
 * @param {{ create?: boolean }} [options]
 * @returns {Promise<{ conn?: Connection, targetId: string, created: boolean, browser?: string, missing?: boolean }>}
 */
export async function connectSite(settings, site, options = {}) {
  const info = await ensureBrowser(settings)
  let target = await findSiteTarget(settings, site)
  let created = false
  if (target === undefined) {
    if (options.create === false) {
      return { targetId: '', created: false, browser: info.Browser, missing: true }
    }
    target = await newTarget(settings.port, site.url)
    created = true
  }
  const conn = await Connection.open(target.webSocketDebuggerUrl)
  await conn.send('Page.enable').catch(() => undefined)
  await conn.send('Runtime.enable').catch(() => undefined)
  // Streaming answers stall in background tabs; make this the active tab.
  await conn.send('Page.bringToFront').catch(() => undefined)
  return { conn, targetId: target.id, created, browser: info.Browser }
}

/**
 * Navigate a connected page and wait for its document to finish loading.
 *
 * @param {Connection} conn
 * @param {string} url
 * @param {{ timeoutMs?: number }} [options]
 */
export async function navigate(conn, url, options = {}) {
  const { timeoutMs = 30000 } = options
  await conn.send('Page.navigate', { url }, timeoutMs)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await conn.send('Runtime.evaluate', {
      expression: 'document.readyState',
      returnByValue: true,
    }, 5000).catch(() => ({ result: { value: 'loading' } }))
    if (state.result?.value === 'complete') return
    await sleep(300)
  }
}
