/**
 * `webchat` LLM route: expose the free chat web UIs as models of the Harness.
 *
 * The adapter turns one agent call into one question typed into the site's page
 * (the same dedicated browser the tools use) and returns the page's answer as
 * the model's text. There is no API token involved; the cost is the web session
 * the user already signed in to.
 *
 * Limits are real and reflected in the model badges: no tool calling, no system
 * prompt control, and only the conversation's latest user message is sent (the
 * page keeps its own chat history, so follow-ups still have their context).
 */

import { mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { askSite } from './ask.js'

const PROVIDER = 'webchat'

/** Sites whose composer accepts image attachments through the shared upload input. */
const IMAGE_CAPABLE = new Set(['deepseek'])

const BADGE = { text: { en: 'web UI', zh: '网页版' }, tone: 'info' }

const EXTENSION = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
}

function modalitiesFor(siteId) {
  return IMAGE_CAPABLE.has(siteId) ? ['text', 'image'] : ['text']
}

/**
 * Reduce the assembled request to the text this provider can actually send: the
 * latest user message. Empty when that message only carries images.
 *
 * @param {readonly any[]} messages assembled request messages.
 * @returns {string}
 */
export function promptFromMessages(messages) {
  const list = Array.isArray(messages) ? messages : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'user') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    return blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim()
  }
  return ''
}

/**
 * Materialize the latest user message's image attachments as local files the
 * browser page can upload. Older images are ignored: the page keeps its own
 * conversation history, and the current ask is what gets typed in.
 *
 * @param {{ ctx?: any, settings: Record<string, any>, sites: Record<string, any> }} env
 * @param {readonly any[]} messages assembled request messages.
 * @param {AbortSignal} [signal]
 * @returns {Promise<string[]>} absolute file paths, newest message order.
 */
export async function imageFilesFrom(env, messages, signal) {
  const list = Array.isArray(messages) ? messages : []
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index]
    if (message?.role !== 'user') continue
    const blocks = Array.isArray(message.content) ? message.content : []
    const images = blocks.filter((block) => block?.type === 'image' && block.offloaded !== true)
    if (images.length === 0) return []
    const attachments = typeof env.ctx?.get === 'function' ? env.ctx.get('attachments') : undefined
    if (attachments === undefined) {
      throw new Error('网页版模型收到了图片，但这个会话没有可用的附件服务')
    }
    const created = []
    try {
      const dir = join(tmpdir(), 'dsh-webchat-images')
      await mkdir(dir, { recursive: true })
      for (const block of images) {
        const ref = block?.attachment
        if (ref === undefined || typeof ref.attachmentId !== 'string') continue
        const image = await attachments.readImageRequest(ref, {
          width: Number(ref.width ?? 1536),
          height: Number(ref.height ?? 1536),
          maxImageBytes: 10 * 1024 * 1024,
          imageTargetBytes: 3 * 1024 * 1024,
        }, signal)
        const extension = EXTENSION[String(image.mediaType ?? ref.mediaType ?? 'image/png')] ?? 'png'
        const file = join(dir, `webchat-${Date.now()}-${created.length}.${extension}`)
        await writeFile(file, Buffer.from(image.data))
        created.push(file)
      }
      return created
    } catch (error) {
      await Promise.all(created.map((file) => rm(file, { force: true }).catch(() => undefined)))
      throw error
    }
  }
  return []
}

/**
 * Create the adapter instance for one site table.
 *
 * @param {{ settings: Record<string, any>, sites: Record<string, any> }} env resolved plugin env.
 * @returns {{ providerInfo: Function, listModels: Function, resolveModel: Function, stream: Function }}
 */
export function createWebchatAdapter(env) {
  /** One ask at a time per site: a page has a single composer and conversation. */
  const locks = new Map()

  function withSiteLock(site, run) {
    const previous = locks.get(site) ?? Promise.resolve()
    const current = previous.then(run, run)
    const tail = current.then(() => undefined, () => undefined)
    locks.set(site, tail)
    return current
  }

  return {
    providerInfo(provider) {
      return { id: provider, name: '网页版 WebChat（免费）' }
    },

    // The runtime calls this surface as methods; a plain object must supply the
    // same defaults the abstract LlmAdapter class documents.
    providerRetryPolicy() {
      return undefined
    },

    imageRequestPricing() {
      return undefined
    },

    imageRequestTarget(_provider, _model, image) {
      return { width: image.width, height: image.height, maxBytes: image.bytes }
    },

    async listModels(provider) {
      return Object.entries(env.sites).map(([id, site]) => ({
        provider,
        id,
        name: `${site.label ?? id} 网页版`,
        description: `通过已在专用浏览器里登录的 ${site.label ?? id} 网页对话回答，不消耗 API token；不支持工具调用。`,
        inputModalities: modalitiesFor(id),
        badge: BADGE,
      }))
    },

    async resolveModel(provider, model) {
      const site = env.sites[model]
      if (site === undefined) throw new Error(`Unknown webchat model "${model}". Known models: ${Object.keys(env.sites).join(', ')}`)
      return { provider, id: model, name: `${site.label ?? model} 网页版`, inputModalities: modalitiesFor(model), badge: BADGE }
    },

    async prepareCall(provider, model, signal) {
      const resolved = await this.resolveModel(provider, model, signal)
      return { model: resolved, stream: (options) => this.stream(options) }
    },

    async *stream(options) {
      const model = String(options?.model ?? '')
      const site = env.sites[model]
      if (site === undefined) throw new Error(`Unknown webchat model "${model}". Known models: ${Object.keys(env.sites).join(', ')}`)
      const prompt = promptFromMessages(options?.messages)
      const images = await imageFilesFrom(env, options?.messages, options?.signal)
      if (prompt.length === 0 && images.length === 0) {
        throw new Error('webchat needs a text or image user message to send to the page')
      }
      const timeoutMs = env.settings.askTimeoutMs ?? 180000

      let result
      try {
        result = await withSiteLock(model, () => askSite(env, model, prompt, {
          timeoutMs,
          signal: options?.signal,
          images,
        }))
      } finally {
        await Promise.all(images.map((file) => rm(file, { force: true }).catch(() => undefined)))
      }
      const text = String(result.answer ?? '')
      if (text.trim().length === 0) throw new Error(`${site.label ?? model} 网页版返回了空回答`)

      const block = { type: 'text', text }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }
      yield { type: 'finish', reason: { kind: 'stop' }, replayState: {
        response: { site: model, url: result.url, elapsedMs: result.elapsedMs },
      } }
    },
  }
}

export { PROVIDER }
