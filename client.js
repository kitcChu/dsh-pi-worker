/**
 * Pure HTTP client for the pi-local-worker LAN bridge.
 *
 * Server side (DONE, see HANDOFF.md / github.com/kitcChu/pi-local-worker):
 * a pi extension runs an HTTP server inside a live pi session.
 *
 *   GET  /health  -> { ok, busy, port }        (200)
 *   POST /prompt  -> { text }                  (200, blocks until pi settles)
 *
 * Errors: 401 bad/missing token, 400 malformed/empty message,
 * 409 {"error":"agent busy"}, 504 {"error":"prompt timed out"} (>10 min).
 * The deployed server requires the Bearer token on /health as well as
 * /prompt, so the token is sent on every request.
 *
 * This module has no cordis or @deepseek-ai imports: the host plugin and
 * standalone node test scripts share it verbatim. All results are plain
 * objects: { ok: true, ... } or { ok: false, kind, detail, status? } where
 * kind is one of config | unauthorized | busy | timeout | bad-request |
 * unreachable | bad-response | aborted.
 */

import { readFile } from 'node:fs/promises'

const DEFAULT_BASE_URL = 'http://127.0.0.1:8900'
const DEFAULT_TIMEOUT_MS = 660_000 // server prompts time out at 10 min; leave client headroom
const DEFAULT_BUSY_WAIT_MS = 90_000 // on 409, poll /health this long before giving up
const DEFAULT_BUSY_POLL_MS = 3_000
const HEALTH_TIMEOUT_MS = 10_000

function positiveNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback
}

function nonNegativeNumber(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function normalizeBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return DEFAULT_BASE_URL
  return value.trim().replace(/\/+$/, '')
}

function errorDetail(error) {
  if (error instanceof Error) {
    const code = error.cause !== null && typeof error.cause === 'object' ? error.cause.code : undefined
    return code === undefined ? error.message : `${error.message} (${code})`
  }
  return String(error)
}

function truncate(text, max) {
  if (typeof text !== 'string') return ''
  return text.length <= max ? text : `${text.slice(0, max)}…`
}

/**
 * Sleep ms, or wake early when signal aborts.
 * Resolves true when the full sleep elapsed, false when cancelled.
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal !== undefined && signal.aborted) {
      resolve(false)
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      resolve(false)
    }
    const timer = setTimeout(() => {
      if (signal !== undefined) signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, ms)
    if (signal !== undefined) signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class WorkerClient {
  /**
   * @param {object} options
   * @param {string} [options.baseUrl]   worker origin, e.g. http://192.0.2.10:8900
   * @param {string} [options.token]     inline bearer token
   * @param {string} [options.tokenFile] path to a file holding the token (wins over token)
   * @param {number} [options.timeoutMs] client timeout for /prompt (default 660000)
   * @param {number} [options.busyWaitMs] on 409, how long to wait for the worker to free up (default 90000)
   * @param {number} [options.busyPollMs] /health poll interval while waiting (default 3000)
   * @param {Function} [options.fetchImpl]   injectable fetch (tests)
   * @param {Function} [options.readFileImpl] injectable file reader (tests)
   */
  constructor(options = {}) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl)
    this.token = typeof options.token === 'string' ? options.token.trim() : ''
    this.tokenFile = typeof options.tokenFile === 'string' ? options.tokenFile.trim() : ''
    this.timeoutMs = positiveNumber(options.timeoutMs, DEFAULT_TIMEOUT_MS)
    this.busyWaitMs = nonNegativeNumber(options.busyWaitMs, DEFAULT_BUSY_WAIT_MS)
    this.busyPollMs = positiveNumber(options.busyPollMs, DEFAULT_BUSY_POLL_MS)
    this.fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : globalThis.fetch
    this.readFileImpl = typeof options.readFileImpl === 'function' ? options.readFileImpl : readFile
    this._resolvedToken = undefined
  }

  /** Resolve the bearer token once; tokenFile wins over the inline token. */
  async resolveToken() {
    if (this._resolvedToken !== undefined) return this._resolvedToken
    let token = this.token
    if (this.tokenFile !== '') {
      try {
        const raw = await this.readFileImpl(this.tokenFile, 'utf8')
        token = String(raw).trim()
        if (token === '') {
          this._resolvedToken = { error: `token file ${this.tokenFile} is empty` }
          return this._resolvedToken
        }
      } catch (error) {
        this._resolvedToken = { error: `token file ${this.tokenFile} could not be read: ${errorDetail(error)}` }
        return this._resolvedToken
      }
    }
    if (token === '') {
      this._resolvedToken = { error: 'no worker token configured: set the token or tokenFile option' }
      return this._resolvedToken
    }
    this._resolvedToken = token
    return this._resolvedToken
  }

  /**
   * fetch with the caller signal and a timeout combined into one AbortSignal.
   * Returns { response } or { error: { ok: false, kind, detail } }.
   */
  async _fetch(method, path, token, { body, signal, timeoutMs }) {
    const controller = new AbortController()
    let timedOut = false
    const onCallerAbort = () => controller.abort()
    if (signal !== undefined) {
      if (signal.aborted) controller.abort()
      else signal.addEventListener('abort', onCallerAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
    const headers = { Authorization: `Bearer ${token}` }
    if (body !== undefined) headers['Content-Type'] = 'application/json'
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      })
      return { response }
    } catch (error) {
      if (signal !== undefined && signal.aborted) {
        return { error: { ok: false, kind: 'aborted', detail: 'the call was cancelled' } }
      }
      if (timedOut) {
        return {
          error: {
            ok: false,
            kind: 'timeout',
            detail: `${method} ${path} exceeded the ${timeoutMs} ms client timeout`,
          },
        }
      }
      return {
        error: {
          ok: false,
          kind: 'unreachable',
          detail: `cannot reach the worker at ${this.baseUrl}${path}: ${errorDetail(error)}`,
        },
      }
    } finally {
      clearTimeout(timer)
      if (signal !== undefined) signal.removeEventListener('abort', onCallerAbort)
    }
  }

  /** Read a response body as JSON when possible, keeping the raw text. */
  async _body(response) {
    const text = await response.text()
    if (text === '') return { value: undefined, text }
    try {
      return { value: JSON.parse(text), text }
    } catch {
      return { value: undefined, text }
    }
  }

  /** GET /health -> { ok: true, busy, port } | { ok: false, kind, detail, status? } */
  async health(signal) {
    const token = await this.resolveToken()
    if (token.error !== undefined) return { ok: false, kind: 'config', detail: token.error }
    const { response, error } = await this._fetch('GET', '/health', token, {
      signal,
      timeoutMs: HEALTH_TIMEOUT_MS,
    })
    if (error !== undefined) return error
    if (response.status === 401) {
      return {
        ok: false,
        kind: 'unauthorized',
        status: 401,
        detail: 'the worker rejected the token (401): check the token / tokenFile config',
      }
    }
    if (!response.ok) {
      const { text } = await this._body(response)
      return {
        ok: false,
        kind: 'bad-response',
        status: response.status,
        detail: `GET /health returned ${response.status}: ${truncate(text, 200)}`,
      }
    }
    const { value } = await this._body(response)
    if (value === undefined || typeof value !== 'object' || typeof value.busy !== 'boolean') {
      return {
        ok: false,
        kind: 'bad-response',
        status: response.status,
        detail: 'GET /health returned an unexpected body (expected { ok, busy, port })',
      }
    }
    return {
      ok: true,
      busy: value.busy,
      port: typeof value.port === 'number' ? value.port : undefined,
      ...(typeof value.model === 'string' ? { model: value.model } : {}),
      ...(typeof value.thinking === 'string' ? { thinking: value.thinking } : {}),
      ...(typeof value.timeoutMs === 'number' ? { timeoutMs: value.timeoutMs } : {}),
    }
  }

  /**
   * POST /prompt, blocking until pi settles. On 409 (another prompt running),
   * poll /health until the worker frees up (bounded by busyWaitMs) and retry
   * once; otherwise return a busy error.
   */
  /**
   * @param {string} message
   * @param {AbortSignal} [signal]
   * @param {object} [options]
   * @param {string} [options.model]    per-prompt model override, "provider/modelId"
   * @param {string} [options.thinking] per-prompt thinking level
   */
  async prompt(message, signal, options = {}) {
    if (typeof message !== 'string' || message.trim() === '') {
      return { ok: false, kind: 'bad-request', detail: 'message must be a non-empty string' }
    }
    const overrides = {}
    if (typeof options.model === 'string' && options.model.trim() !== '') overrides.model = options.model.trim()
    if (typeof options.thinking === 'string' && options.thinking.trim() !== '') overrides.thinking = options.thinking.trim()
    const token = await this.resolveToken()
    if (token.error !== undefined) return { ok: false, kind: 'config', detail: token.error }
    let result = await this._sendPrompt(message, token, signal, overrides)
    if (result.ok === false && result.kind === 'busy' && this.busyWaitMs > 0) {
      const deadline = Date.now() + this.busyWaitMs
      while (Date.now() < deadline) {
        const wait = Math.min(this.busyPollMs, Math.max(deadline - Date.now(), 0))
        const slept = await sleep(wait, signal)
        if (!slept) {
          return { ok: false, kind: 'aborted', detail: 'the call was cancelled while waiting for the worker' }
        }
        const health = await this.health(signal)
        if (health.ok === false && (health.kind === 'unauthorized' || health.kind === 'aborted')) return health
        if (health.ok === true && health.busy === false) {
          result = await this._sendPrompt(message, token, signal, overrides)
          break
        }
        // Worker still busy (or briefly unreachable): keep polling until the deadline.
      }
      if (result.ok === false && result.kind === 'busy') {
        return {
          ok: false,
          kind: 'busy',
          detail: `the pi worker is still busy with another prompt after waiting ${this.busyWaitMs} ms; retry later`,
        }
      }
    }
    return result
  }

  async _sendPrompt(message, token, signal, overrides = {}) {
    const { response, error } = await this._fetch('POST', '/prompt', token, {
      body: { message, ...overrides },
      signal,
      timeoutMs: this.timeoutMs,
    })
    if (error !== undefined) return error
    if (response.status === 409) {
      return {
        ok: false,
        kind: 'busy',
        status: 409,
        detail: 'another prompt is running on the pi worker (409)',
      }
    }
    if (response.status === 401) {
      return {
        ok: false,
        kind: 'unauthorized',
        status: 401,
        detail: 'the worker rejected the token (401): check the token / tokenFile config',
      }
    }
    if (response.status === 400) {
      const { value, text } = await this._body(response)
      const serverError =
        value !== undefined && typeof value === 'object' && typeof value.error === 'string'
          ? value.error
          : truncate(text, 200)
      return {
        ok: false,
        kind: 'bad-request',
        status: 400,
        detail: `the worker rejected the prompt (400): ${serverError}`,
      }
    }
    if (response.status === 504) {
      return {
        ok: false,
        kind: 'timeout',
        status: 504,
        detail:
          'the pi worker hit its server-side prompt timeout (504, 10 min default); the prompt may still be running — check pi_worker_status before resending',
      }
    }
    if (!response.ok) {
      const { text } = await this._body(response)
      return {
        ok: false,
        kind: 'bad-response',
        status: response.status,
        detail: `POST /prompt returned ${response.status}: ${truncate(text, 200)}`,
      }
    }
    const { value } = await this._body(response)
    if (value === undefined || typeof value !== 'object' || typeof value.text !== 'string') {
      return {
        ok: false,
        kind: 'bad-response',
        status: response.status,
        detail: 'POST /prompt returned an unexpected body (expected { text })',
      }
    }
    return { ok: true, text: value.text }
  }

  /** POST /abort — cancel the running prompt. Returns { ok, aborted }. */
  async abort(signal) {
    const token = await this.resolveToken()
    if (token.error !== undefined) return { ok: false, kind: 'config', detail: token.error }
    const { response, error } = await this._fetch('POST', '/abort', token, {
      signal,
      timeoutMs: HEALTH_TIMEOUT_MS,
    })
    if (error !== undefined) return error
    if (response.status === 401) {
      return { ok: false, kind: 'unauthorized', status: 401, detail: 'the worker rejected the token (401)' }
    }
    if (!response.ok) {
      const { text } = await this._body(response)
      return { ok: false, kind: 'bad-response', status: response.status, detail: `POST /abort returned ${response.status}: ${truncate(text, 200)}` }
    }
    const { value } = await this._body(response)
    if (value === undefined || typeof value !== 'object' || typeof value.aborted !== 'boolean') {
      return { ok: false, kind: 'bad-response', status: response.status, detail: 'POST /abort returned an unexpected body (expected { ok, aborted })' }
    }
    return { ok: true, aborted: value.aborted }
  }

  /** POST /reset — fresh session (drops conversation history). 409 when busy. */
  async reset(signal) {
    const token = await this.resolveToken()
    if (token.error !== undefined) return { ok: false, kind: 'config', detail: token.error }
    const { response, error } = await this._fetch('POST', '/reset', token, {
      signal,
      timeoutMs: HEALTH_TIMEOUT_MS,
    })
    if (error !== undefined) return error
    if (response.status === 409) {
      return { ok: false, kind: 'busy', status: 409, detail: 'the pi worker is busy; call pi_worker_abort first' }
    }
    if (response.status === 401) {
      return { ok: false, kind: 'unauthorized', status: 401, detail: 'the worker rejected the token (401)' }
    }
    if (!response.ok) {
      const { text } = await this._body(response)
      return { ok: false, kind: 'bad-response', status: response.status, detail: `POST /reset returned ${response.status}: ${truncate(text, 200)}` }
    }
    return { ok: true }
  }
}
