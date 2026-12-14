/**
 * Default site profiles. Each entry describes one chat web UI well enough for
 * the generic automation in `ask.js`: where it lives, how to find its composer,
 * how to spot an answer, and how to tell that it is still generating.
 *
 * Selectors are only defaults. Any field can be overridden from the bundle's
 * `cordis.patch.yml` config (`sites.<name>`) without touching this file, which
 * matters because these products change their markup.
 */

/** @typedef {{
 *   url: string,
 *   newChatUrl?: string,
 *   label?: string,
 *   composer: string[],
 *   reply: string[],
 *   sendButton?: string[],
 *   busy?: string[],
 *   readyTimeoutMs?: number,
 * }} SiteProfile */

/** @type {Record<string, SiteProfile>} */
export const DEFAULT_SITES = {
  deepseek: {
    label: 'DeepSeek',
    url: 'https://chat.deepseek.com/',
    newChatUrl: 'https://chat.deepseek.com/',
    composer: ['textarea[placeholder]', 'textarea', '#chat-input'],
    reply: ['div.ds-markdown', '.ds-markdown', '.ds-assistant-message-main-content'],
    sendButton: ['button[type="submit"]', 'div[role="button"][class*="ds-button--circle"]', 'div[role="button"][aria-disabled="false"]', '[aria-label*="发送"]', '[aria-label*="Send"]'],
    busy: ['div[class*="stop"]', '[aria-label*="停止"]'],
  },
  chatgpt: {
    label: 'ChatGPT',
    url: 'https://chatgpt.com/',
    newChatUrl: 'https://chatgpt.com/',
    composer: ['#prompt-textarea', 'div[contenteditable="true"]', 'textarea[data-id]'],
    reply: ['[data-message-author-role="assistant"]', 'article[data-testid^="conversation-turn"] [data-message-author-role="assistant"]'],
    sendButton: ['button[data-testid="send-button"]', 'button[aria-label*="Send"]', 'button[aria-label*="发送"]'],
    busy: ['button[data-testid="stop-button"]', '[aria-label*="Stop"]', '[aria-label*="停止"]'],
  },
  claude: {
    label: 'Claude',
    url: 'https://claude.ai/new',
    newChatUrl: 'https://claude.ai/new',
    composer: ['div[contenteditable="true"]', 'fieldset div[contenteditable="true"]'],
    reply: [
      'div[data-testid="assistant-message"] [class*="standard-markdown"]',
      'div[data-testid="assistant-message"] div.prose',
      'div[data-testid="assistant-message"]',
    ],
    sendButton: ['button[aria-label*="Send"]', 'button[aria-label*="发送"]', 'button[type="submit"]'],
    busy: ['button[aria-label*="Stop"]', '[aria-label*="停止"]'],
  },
  gemini: {
    label: 'Gemini',
    url: 'https://gemini.google.com/app',
    newChatUrl: 'https://gemini.google.com/app',
    composer: ['rich-textarea div[contenteditable="true"]', 'div[contenteditable="true"]'],
    reply: ['.model-response-text', 'structured-content-container.model-response-text', 'message-content'],
    sendButton: ['button[aria-label*="Send"]', 'button[aria-label*="发送"]'],
    busy: ['button[aria-label*="Stop"]', '[aria-label*="停止"]'],
  },
}

/** Settings that are not per-site. */
export const DEFAULTS = {
  port: 9333,
  chromePath: '',
  profileDir: '',
  // Cloudflare fronts claude.ai and refuses headless Chrome, so the default is a
  // real window parked off-screen: silent for the user, still passes the check.
  headless: false,
  windowPosition: '-32000,-32000',
  launchTimeoutMs: 25000,
  askTimeoutMs: 180000,
  pollMs: 900,
  settlePolls: 3,
  promptCharLimit: 20000,
}

/**
 * Merge user configuration over the defaults.
 *
 * @param {Record<string, unknown> | undefined} config raw bundle config.
 * @returns {{ settings: typeof DEFAULTS & Record<string, unknown>, sites: Record<string, SiteProfile> }}
 */
export function resolveConfig(config = {}) {
  const settings = { ...DEFAULTS, ...withoutSiteKeys(config) }
  const overrides = (config.sites ?? {})
  const sites = {}
  for (const [name, base] of Object.entries(DEFAULT_SITES)) {
    sites[name] = mergeSite(base, overrides[name] ?? {})
  }
  for (const [name, extra] of Object.entries(overrides)) {
    if (sites[name] === undefined && extra !== null && typeof extra === 'object' && extra.url) {
      sites[name] = mergeSite({ composer: [], reply: [], ...extra }, {})
    }
  }
  return { settings, sites }
}

function withoutSiteKeys(config) {
  const { sites, ...rest } = config
  return rest
}

function mergeSite(base, override) {
  const merged = { ...base }
  for (const [key, value] of Object.entries(override)) {
    merged[key] = Array.isArray(value) ? value : value
  }
  return merged
}

/** Chat sites the plugin can drive, in a stable order. */
export function siteNames(sites) {
  return Object.keys(sites)
}
