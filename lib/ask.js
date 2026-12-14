/**
 * The ask/probe flows: type a prompt into a site's composer, submit it, then read
 * the assistant answer that appears. Everything here is site-agnostic; the
 * selectors come from the resolved site profile.
 */

import { attachFiles, connectSite, navigate, sleep } from './browser.js'
import { evaluate } from './cdp.js'
import * as page from './page.js'

/** A failure that carries user-facing guidance (for example: log in first). */
export class WebchatError extends Error {
  /**
   * @param {string} message
   * @param {{ code?: string, site?: string, url?: string, title?: string, hints?: unknown, bodyText?: string }} [info]
   */
  constructor(message, info = {}) {
    super(message)
    this.name = 'WebchatError'
    this.code = info.code ?? 'webchat-error'
    this.site = info.site
    this.url = info.url
    this.title = info.title
    this.hints = info.hints
    this.bodyText = info.bodyText
  }
}

// A page that only shows its sign-in form: URL first, then unmistakable copy.
// Plain "登录"/"sign in" appears in every footer link, so it is not a signal.
const LOGIN_URL = /\/(sign_in|signin|login|auth|log_in)\b|[?&](next|returnTo|redirect)=|accounts\.google\.|login\.microsoftonline\./i
const LOGIN_COPY = /(登录或创建|使用手机号登录|扫码登录|密码登录|sign in to (chatgpt|continue)|log in to (chatgpt|continue)|enter your password|forgot password)/i

function loginHint(snapshot) {
  if (LOGIN_URL.test(String(snapshot?.url ?? ''))) return true
  return LOGIN_COPY.test(String(snapshot?.bodyText ?? ''))
}

/** Guidance that matches the browser mode: a headless window cannot be signed in. */
function signInHint(settings) {
  return settings?.headless === true
    ? '（当前是无头模式，看不到窗口：先把配置里的 headless 改成 false，重装后 webchat_open 登录一次；登录态会保留）'
    : '调 webchat_open 会把专用窗口移到屏幕上，在里面登录一次即可，之后会话会保留。'
}

// Cloudflare's interstitial ("正在进行安全验证" / "请稍候") means the page never
// reached the app, usually because headless Chrome is being refused.
const BOT_CHECK = /(正在进行安全验证|请稍候|checking your browser|just a moment|verify you are human|cf-browser-verification)/i

function botCheckHint(settings, snapshot) {
  if (!BOT_CHECK.test(String(snapshot?.bodyText ?? '')) && !BOT_CHECK.test(String(snapshot?.title ?? ''))) return ''
  return settings?.headless === true
    ? '（该站点的人机验证拒绝无头浏览器：把配置里的 headless 改成 false 后重试）'
    : '（站点正在做人机验证，稍等几秒再问一次即可）'
}
/**
 * Wait until the site's composer exists.
 *
 * @param {import('./cdp.js').Connection} conn
 * @param {import('./sites.js').SiteProfile} site
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Record<string, any>>} the last composer probe.
 */
export async function waitForComposer(conn, site, options = {}) {
  const { timeoutMs = site.readyTimeoutMs ?? 25000 } = options
  const probe = page.composerProbe(site)
  const deadline = Date.now() + timeoutMs
  let state
  while (Date.now() < deadline) {
    state = await evaluate(conn, probe).catch(() => undefined)
    if (state?.found) return state
    await sleep(400)
  }
  return state ?? { found: false }
}

/**
 * Open (or focus) one site and report whether it is ready to answer.
 *
 * @param {{ settings: Record<string, any>, sites: Record<string, any> }} env
 * @param {string} name site key.
 * @param {{ open?: boolean, timeoutMs?: number }} [options]
 */
export async function probeSite(env, name, options = {}) {
  const site = env.sites[name]
  if (site === undefined) throw new WebchatError(`Unknown chat site "${name}". Known sites: ${Object.keys(env.sites).join(', ')}`, { code: 'unknown-site' })
  const open = options.open === true
  const { conn, targetId, missing } = await connectSite(env.settings, site, { create: open })
  if (missing === true) {
    return { site: name, ready: false, login: false, url: '', title: '', selector: null, targetId }
  }
  try {
    if (open) await navigate(conn, site.url).catch(() => undefined)
    const state = await waitForComposer(conn, site, { timeoutMs: options.timeoutMs ?? 15000 })
    return {
      site: name,
      ready: state.found === true,
      url: state.url,
      title: state.title,
      login: state.found !== true && loginHint(state),
      selector: state.selector ?? null,
      targetId,
    }
  } finally {
    conn.close()
  }
}

/**
 * Ask one site and return its answer.
 *
 * @param {{ settings: Record<string, any>, sites: Record<string, any> }} env
 * @param {string} name site key.
 * @param {string} prompt user question.
 * @param {{
 *   newConversation?: boolean,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 *   images?: string[],
 * }} [options] `images` are local image paths handed to the page's upload input.
 * @returns {Promise<{ site: string, answer: string, url: string, title: string, elapsedMs: number, complete: boolean, note?: string }>}
 */
export async function askSite(env, name, prompt, options = {}) {
  const site = env.sites[name]
  if (site === undefined) throw new WebchatError(`Unknown chat site "${name}". Known sites: ${Object.keys(env.sites).join(', ')}`, { code: 'unknown-site' })
  const { settings } = env
  const timeoutMs = options.timeoutMs ?? settings.askTimeoutMs ?? 180000
  const pollMs = settings.pollMs ?? 900
  const settlePolls = settings.settlePolls ?? 3
  const limit = settings.promptCharLimit ?? 20000
  const text = String(prompt ?? '')
  const images = (Array.isArray(options.images) ? options.images : []).filter((file) => typeof file === 'string' && file.length > 0)
  if (text.trim().length === 0 && images.length === 0) throw new WebchatError('The prompt is empty', { code: 'empty-prompt' })
  if (text.length > limit) throw new WebchatError(`The prompt is longer than the ${limit} character limit`, { code: 'prompt-too-long' })

  const started = Date.now()
  const { conn } = await connectSite(settings, site)
  try {
    if (options.newConversation === true) {
      const url = site.newChatUrl ?? site.url
      await navigate(conn, url, { timeoutMs: Math.min(45000, timeoutMs) })
    }
    const ready = await waitForComposer(conn, site, { timeoutMs: Math.min(30000, timeoutMs) })
    if (ready.found !== true) {
      const target = site.label ?? name
      const botHint = botCheckHint(settings, ready)
      throw new WebchatError(
        loginHint(ready)
          ? `${target} needs a signed-in session. Open it with webchat_open and log in inside that browser window, then retry.${signInHint(settings)}`
          : `${target} did not show its message box (page state ${ready.readyState ?? 'unknown'}). Open it with webchat_open and check the page; if the layout changed, update sites.${name}.composer in the bundle config.${botHint}`,
        { code: 'not-ready', site: name, url: ready.url, title: ready.title, hints: ready.hints, bodyText: ready.bodyText },
      )
    }

    const baseline = await evaluate(conn, page.replySnapshot(site))
    if (images.length > 0) await attachFiles(conn, images)
    const focus = await evaluate(conn, page.focusComposer(site))
    if (focus?.ok !== true) throw new WebchatError(`${site.label ?? name} message box could not be focused`, { code: 'focus-failed', site: name })

    if (text.trim().length > 0) {
      await conn.send('Input.insertText', { text }, 15000)
      await sleep(150)
      const typed = await evaluate(conn, page.composerText(site))
      if (typed?.found === true && String(typed.text ?? '').trim().length === 0) {
        throw new WebchatError(`${site.label ?? name} did not accept the typed prompt`, { code: 'typing-failed', site: name })
      }

      await pressEnter(conn)
      let cleared = await composerCleared(conn, site)
      for (let attempt = 0; attempt < 2 && !cleared; attempt += 1) {
        await sleep(700)
        await pressEnter(conn)
        cleared = await composerCleared(conn, site)
      }
      if (!cleared) {
        await evaluate(conn, page.clickSendButton(site)).catch(() => undefined)
        await sleep(1100)
      }
    } else {
      // Image-only message: Enter on an empty composer would do nothing, so
      // press the page's own send control instead.
      await evaluate(conn, page.clickSendButton(site)).catch(() => undefined)
      await sleep(1500)
    }

    const initialCount = Number(baseline?.count ?? 0)
    const initialLast = String(baseline?.last ?? '')
    let lastText = ''
    let stable = 0
    let complete = false
    const deadline = Date.now() + timeoutMs

    while (Date.now() < deadline) {
      if (options.signal?.aborted === true) throw new WebchatError('The call was cancelled', { code: 'cancelled', site: name })
      const snapshot = await evaluate(conn, page.replySnapshot(site)).catch(() => undefined)
      if (snapshot !== undefined) {
        const grew = snapshot.count > initialCount
          || (snapshot.count === initialCount && String(snapshot.last ?? '') !== initialLast)
        const body = String(snapshot.last ?? '')
        // Some sites echo the prompt as a message bubble before the answer
        // starts; that echo must not be mistaken for an answer.
        const isEcho = body.replace(/\s+/g, ' ').trim() === text.replace(/\s+/g, ' ').trim()
        if (grew && body.trim().length > 0 && !isEcho) {
          if (body === lastText) stable += 1
          else { lastText = body; stable = 0 }
          if (stable >= settlePolls) {
            const busy = await evaluate(conn, page.busyProbe(site)).catch(() => ({ busy: true }))
            if (busy?.busy !== true) {
              // A short pause can also mean a stalled stream in a hidden tab, so
              // confirm once more before declaring the answer finished.
              await sleep(1200)
              const again = await evaluate(conn, page.replySnapshot(site)).catch(() => undefined)
              if (again !== undefined && String(again.last ?? '') === body) { complete = true; break }
              lastText = String(again?.last ?? '')
              stable = 0
            }
          }
          await evaluate(conn, page.revealLatest(site)).catch(() => undefined)
        } else if (lastText.length === 0 && Date.now() - started > 15000) {
          const info = await evaluate(conn, page.pageInfo())
          if (loginHint({ bodyText: await bodyText(conn), url: info?.url })) {
            throw new WebchatError(
              `${site.label ?? name} is not signed in. Open it with webchat_open and log in inside that browser window, then retry.${signInHint(settings)}`,
              { code: 'login-required', site: name, url: info?.url, title: info?.title, bodyText: await bodyText(conn) },
            )
          }
        }
      }
      await sleep(pollMs)
    }

    if (lastText.trim().length === 0) {
      throw new WebchatError(`${site.label ?? name} produced no answer within ${Math.round(timeoutMs / 1000)} s`, {
        code: 'no-answer',
        site: name,
        url: await evaluate(conn, 'location.href').catch(() => undefined),
        title: await evaluate(conn, 'document.title').catch(() => undefined),
        bodyText: await bodyText(conn),
      })
    }

    const info = await evaluate(conn, page.pageInfo()).catch(() => ({ url: site.url, title: '' }))
    return {
      site: name,
      answer: cleanAnswer(lastText),
      url: String(info?.url ?? site.url),
      title: String(info?.title ?? ''),
      elapsedMs: Date.now() - started,
      complete,
      ...(complete ? {} : { note: `The answer may still be growing (stopped at ${Math.round(timeoutMs / 1000)} s)` }),
    }
  } finally {
    conn.close()
  }
}

async function composerCleared(conn, site) {
  const state = await evaluate(conn, page.composerText(site)).catch(() => ({ text: 'unknown' }))
  return String(state?.text ?? '').trim().length === 0
}

async function pressEnter(conn) {
  // No `text` payload: sending text turns the event into a character insertion,
  // which some composers consume as a newline instead of submitting.
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }
  await conn.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, 10000)
  await conn.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, 10000)
}

async function bodyText(conn) {
  return await evaluate(conn, '(document.body?.innerText ?? "").replace(/\\s+/g, " ").slice(0, 600)').catch(() => '')
}

/**
 * Chat web UIs draw footnote/citation chips as separate one-character elements,
 * so innerText picks them up as stray "-" and digit lines after the answer.
 * Fold them into a single trailing marker instead of returning that noise.
 *
 * @param {string} raw extracted page text.
 * @returns {string} cleaned answer.
 */
export function cleanAnswer(raw) {
  const kept = []
  const refs = []
  for (const line of String(raw ?? '').split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '-' || trimmed === '–') continue
    if (/^\d{1,3}$/.test(trimmed)) { refs.push(trimmed); continue }
    kept.push(line)
  }
  const body = kept
    .join('\n')
    .trim()
    // A chip may also land at the end of its paragraph ("答案。-"), so drop the
    // hyphen when it trails closing punctuation.
    .replace(/([。！？.!?…”』」】》):：；;])[ \t]*-+[ \t]*$/gmu, '$1')
  const unique = [...new Set(refs)]
  if (unique.length === 0) return body
  return `${body}\n\n[网页内引用 ${unique.join(', ')}]`
}
