/**
 * Minimal Chrome DevTools Protocol client.
 *
 * Chrome/Edge is started with `--remote-debugging-port`, so the HTTP endpoints
 * (`/json/version`, `/json/list`, `/json/new`) discover targets and Node's
 * built-in global WebSocket carries the command channel. No npm dependency.
 */

/** Count of CDP commands issued by this plugin in this process (diagnostics). */
let commands = 0

/** @returns {number} */
export function commandCount() {
  return commands
}

function endpoint(port, pathname) {
  return `http://127.0.0.1:${port}${pathname}`
}

/**
 * Read a CDP HTTP endpoint.
 *
 * @param {number} port debugging port.
 * @param {string} pathname endpoint path, e.g. `/json/version`.
 * @param {number} timeoutMs request timeout.
 * @returns {Promise<any>} parsed JSON body.
 */
async function getJson(port, pathname, timeoutMs) {
  const res = await fetch(endpoint(port, pathname), { signal: AbortSignal.timeout(timeoutMs) })
  if (!res.ok) throw new Error(`CDP ${pathname} answered ${res.status}`)
  return await res.json()
}

/** @returns {Promise<{ Browser?: string, webSocketDebuggerUrl?: string }>} */
export async function browserVersion(port, timeoutMs = 2500) {
  return await getJson(port, '/json/version', timeoutMs)
}

/** @returns {Promise<any[]>} every debuggable target. */
export async function listTargets(port, timeoutMs = 4000) {
  return await getJson(port, '/json/list', timeoutMs)
}

/**
 * Open a new tab.
 *
 * @param {number} port debugging port.
 * @param {string} url page to load.
 * @param {number} [timeoutMs] request timeout.
 * @returns {Promise<{ id: string, webSocketDebuggerUrl: string, url: string }>}
 */
export async function newTarget(port, url, timeoutMs = 15000) {
  const res = await fetch(endpoint(port, `/json/new?${encodeURIComponent(url)}`), {
    method: 'PUT',
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`CDP could not open a tab (${res.status})`)
  return await res.json()
}

/** Best-effort tab close. */
export async function closeTarget(port, id) {
  try {
    await fetch(endpoint(port, `/json/close/${encodeURIComponent(id)}`), { signal: AbortSignal.timeout(3000) })
  } catch {
    // The tab is already gone; nothing to do.
  }
}

/** One WebSocket connection to a page target. */
export class Connection {
  #ws
  #nextId = 1
  #pending = new Map()
  #closed = false

  /**
   * @param {string} wsUrl target's `webSocketDebuggerUrl`.
   * @param {number} [timeoutMs] connect timeout.
   * @returns {Promise<Connection>}
   */
  static async open(wsUrl, timeoutMs = 10000) {
    const conn = new Connection()
    await conn.#connect(wsUrl, timeoutMs)
    return conn
  }

  async #connect(wsUrl, timeoutMs) {
    /** @type {WebSocket} */
    const ws = new WebSocket(wsUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close() } catch { /* already closed */ }
        reject(new Error('CDP websocket connect timed out'))
      }, timeoutMs)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', (event) => {
        clearTimeout(timer)
        reject(new Error(`CDP websocket failed: ${event?.message ?? 'connection error'}`))
      }, { once: true })
    })
    ws.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(typeof event.data === 'string' ? event.data : '') } catch { return }
      const id = message.id
      if (typeof id !== 'number') return
      const pending = this.#pending.get(id)
      if (pending === undefined) return
      this.#pending.delete(id)
      if (message.error !== undefined) {
        pending.reject(new Error(`${pending.method}: ${message.error.message ?? 'CDP error'}`))
      } else {
        pending.resolve(message.result ?? {})
      }
    })
    ws.addEventListener('close', () => {
      this.#closed = true
      for (const [, pending] of this.#pending) pending.reject(new Error('CDP connection closed'))
      this.#pending.clear()
    })
    this.#ws = ws
  }

  /**
   * Send one CDP command.
   *
   * @param {string} method e.g. `Runtime.evaluate`.
   * @param {Record<string, unknown>} [params]
   * @param {number} [timeoutMs]
   * @returns {Promise<any>} the command result.
   */
  send(method, params = {}, timeoutMs = 30000) {
    if (this.#closed || this.#ws === undefined) return Promise.reject(new Error('CDP connection is closed'))
    const id = this.#nextId++
    commands += 1
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`${method} timed out after ${timeoutMs} ms`))
      }, timeoutMs)
      this.#pending.set(id, {
        method,
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      try {
        this.#ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        clearTimeout(timer)
        this.#pending.delete(id)
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }

  close() {
    this.#closed = true
    try { this.#ws?.close() } catch { /* already closed */ }
  }
}

/**
 * Evaluate an expression in the page and return its JSON value.
 *
 * @param {Connection} conn page connection.
 * @param {string} expression run in the page.
 * @param {{ awaitPromise?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<any>}
 */
export async function evaluate(conn, expression, options = {}) {
  const { awaitPromise = true, timeoutMs = 30000 } = options
  const result = await conn.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
    allowUnsafeEvalBlockedByCSP: true,
  }, timeoutMs)
  if (result.exceptionDetails !== undefined) {
    const exception = result.exceptionDetails.exception
    throw new Error(exception?.description ?? result.exceptionDetails.text ?? 'page evaluation failed')
  }
  return result.result?.value
}
