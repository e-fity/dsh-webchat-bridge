/**
 * In-page probes and gestures. Every export returns a string that is evaluated
 * inside the page through CDP `Runtime.evaluate`; the browser-side code is kept
 * deliberately small and site-agnostic: selectors come from the site config.
 */

/** Shared helper prelude used by every script. */
function prelude() {
  return `
    const visible = (el) => {
      if (!(el instanceof Element)) return false
      const style = getComputedStyle(el)
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false
      const rect = el.getBoundingClientRect()
      return rect.width > 4 && rect.height > 4
    }
    const pick = (selectors) => {
      for (const selector of selectors) {
        const found = Array.from(document.querySelectorAll(selector)).filter(visible)
        if (found.length > 0) return { element: found[found.length - 1], selector }
      }
      return null
    }
  `
}

/**
 * Report whether a composer exists, plus the page's load state and hints that
 * explain a mismatch.
 *
 * @param {{ composer: string[] }} site
 * @returns {string}
 */
export function composerProbe(site) {
  return `(() => {
    ${prelude()}
    const selectors = ${JSON.stringify(site.composer ?? [])}
    const found = pick(selectors)
    const hints = selectors.map((selector) => ({ selector, count: document.querySelectorAll(selector).length }))
    const bodyText = (document.body?.innerText ?? '').replace(/\\s+/g, ' ').slice(0, 240)
    return {
      found: found !== null,
      selector: found?.selector ?? null,
      tag: found?.element?.tagName ?? null,
      editable: found?.element?.isContentEditable === true,
      url: location.href,
      title: document.title,
      readyState: document.readyState,
      hints,
      bodyText,
    }
  })()`
}

/**
 * Clear the composer and focus it, so `Input.insertText` lands in the right
 * place. Handles React-controlled textareas and contenteditable composers.
 *
 * @param {{ composer: string[] }} site
 * @returns {string}
 */
export function focusComposer(site) {
  return `(() => {
    ${prelude()}
    const found = pick(${JSON.stringify(site.composer ?? [])})
    if (found === null) return { ok: false, reason: 'no composer' }
    const el = found.element
    el.focus()
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      setter?.call(el, '')
      el.dispatchEvent(new Event('input', { bubbles: true }))
    } else {
      const range = document.createRange()
      range.selectNodeContents(el)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      document.execCommand('delete')
    }
    return { ok: true, tag: el.tagName }
  })()`
}

/**
 * Current composer text, used to confirm the prompt landed and the send cleared it.
 *
 * @param {{ composer: string[] }} site
 * @returns {string}
 */
export function composerText(site) {
  return `(() => {
    ${prelude()}
    const found = pick(${JSON.stringify(site.composer ?? [])})
    if (found === null) return { found: false, text: '' }
    const el = found.element
    const text = el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : (el.innerText ?? '')
    return { found: true, text }
  })()`
}

/**
 * Click the site's send button (last resort when Enter did not submit).
 *
 * @param {{ sendButton?: string[] }} site
 * @returns {string}
 */
export function clickSendButton(site) {
  return `(() => {
    ${prelude()}
    const selectors = ${JSON.stringify(site.sendButton ?? [])}
    for (const selector of selectors) {
      const button = Array.from(document.querySelectorAll(selector)).filter(visible).pop()
      if (button !== undefined && !button.disabled) {
        button.click()
        return { ok: true, selector }
      }
    }
    return { ok: false }
  })()`
}

/**
 * Whether the site is still generating an answer (a visible stop control).
 *
 * @param {{ busy?: string[] }} site
 * @returns {string}
 */
export function busyProbe(site) {
  return `(() => {
    ${prelude()}
    const patterns = ${JSON.stringify(site.busy ?? [])}
    for (const selector of patterns) {
      if (Array.from(document.querySelectorAll(selector)).some(visible)) return { busy: true, selector }
    }
    const stop = Array.from(document.querySelectorAll('button, [role="button"]')).find((el) =>
      visible(el) && /stop|停止|中止/i.test((el.getAttribute('aria-label') ?? '') + ' ' + (el.textContent ?? '')))
    return { busy: stop !== undefined, selector: stop ? 'aria-label' : null }
  })()`
}

/**
 * Snapshot the assistant replies visible on the page.
 *
 * @param {{ reply: string[] }} site
 * @returns {string}
 */
export function replySnapshot(site) {
  return `(() => {
    ${prelude()}
    const selectors = ${JSON.stringify(site.reply ?? [])}
    let nodes = []
    let matched = null
    for (const selector of selectors) {
      const found = Array.from(document.querySelectorAll(selector)).filter(visible)
      if (found.length > 0) { nodes = found; matched = selector; break }
    }
    if (nodes.length === 0) {
      const fallback = ['main [class*="markdown"]', 'main [class*="prose"]', '[class*="markdown"]']
      for (const selector of fallback) {
        const found = Array.from(document.querySelectorAll(selector)).filter(visible)
        if (found.length > 0) { nodes = found; matched = selector; break }
      }
    }
    const texts = nodes
      .map((node) => (node.innerText ?? '').trim())
      .filter((text) => text.length > 0)
    return {
      count: texts.length,
      last: texts.length > 0 ? texts[texts.length - 1] : '',
      matched,
      url: location.href,
      title: document.title,
    }
  })()`
}

/**
 * Scroll the newest reply into view (so the page keeps rendering it).
 *
 * @param {{ reply: string[] }} site
 * @returns {string}
 */
export function revealLatest(site) {
  return `(() => {
    ${prelude()}
    const nodes = ${JSON.stringify(site.reply ?? [])}
      .flatMap((selector) => Array.from(document.querySelectorAll(selector)).filter(visible))
    const last = nodes[nodes.length - 1]
    last?.scrollIntoView({ block: 'end' })
    return { ok: last !== undefined }
  })()`
}

/** Page location, title and ready state. */
export function pageInfo() {
  return `({ url: location.href, title: document.title, readyState: document.readyState })`
}
