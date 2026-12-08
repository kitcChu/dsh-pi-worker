/**
 * Host plugin: client side of the pi-local-worker LAN bridge.
 *
 * Registers two agent tools against a pi coding agent running on a LAN
 * worker (see HANDOFF.md / github.com/kitcChu/pi-local-worker):
 *
 *   pi_worker_status  GET  /health
 *   pi_worker_prompt  POST /prompt (blocks until the pi agent settles)
 *
 * The worker executes real shell/file commands on its own machine and keeps
 * conversation history for the process lifetime; both facts are surfaced in
 * the tool descriptions so the model treats it as a remote dev machine.
 *
 * No cordis or @deepseek-ai imports: the tool definitions are plain objects
 * (see the Tool service contract) and all HTTP work lives in client.js.
 */

import { WorkerClient } from './client.js'

export const name = 'pi-local-worker'
export const inject = ['tools']

const DEFAULT_BASE_URL = 'http://127.0.0.1:8900'
const DEFAULT_TIMEOUT_MS = 660_000
const DEFAULT_BUSY_WAIT_MS = 90_000
const DEFAULT_BUSY_POLL_MS = 3_000
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function readString(value, fallback) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : fallback
}

function readNumber(value, fallback, minimum) {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum ? value : fallback
}

function readThinking(value) {
  return typeof value === 'string' && THINKING_LEVELS.includes(value) ? value : undefined
}

function maskToken(token) {
  if (token === '') return '(none)'
  if (token.length <= 8) return '****'
  return `${token.slice(0, 4)}…${token.slice(-4)}`
}

export function apply(ctx, config = {}) {
  const baseUrl = readString(config.baseUrl, DEFAULT_BASE_URL)
  const token = readString(config.token, '')
  const tokenFile = readString(config.tokenFile, '')
  const defaultModel = readString(config.model, '')
  const defaultThinking = readThinking(config.thinking)
  const client = new WorkerClient({
    baseUrl,
    token,
    tokenFile,
    timeoutMs: readNumber(config.timeoutMs, DEFAULT_TIMEOUT_MS, 1_000),
    busyWaitMs: readNumber(config.busyWaitMs, DEFAULT_BUSY_WAIT_MS, 0),
    busyPollMs: readNumber(config.busyPollMs, DEFAULT_BUSY_POLL_MS, 250),
  })

  const statusTool = {
    name: 'pi_worker_status',
    description:
      'Check the pi worker LAN bridge (GET /health). Reports whether the pi coding agent worker is alive and reachable, and whether it is currently busy running another prompt. Takes no arguments. Call this before pi_worker_prompt when a previous call reported the worker as busy.',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the worker bridge answered /health; false on any failure.' },
          busy: { type: 'boolean', description: 'True while the worker is running another prompt (only on success).' },
          port: { type: 'integer', description: 'TCP port the worker listens on (only on success).' },
          baseUrl: { type: 'string', description: 'Base URL of the worker bridge (only on success).' },
          error: { type: 'string', description: 'Failure kind: config, unauthorized, busy, timeout, bad-request, unreachable, bad-response, or aborted (only on failure).' },
          detail: { type: 'string', description: 'Human-readable failure detail (only on failure).' },
          status: { type: 'integer', description: 'HTTP status code when the worker answered with an error (only on failure).' },
        },
      },
      render(_args, value) {
        if (value?.ok === true) {
          const port = typeof value.port === 'number' ? `, port ${value.port}` : ''
          return [{ type: 'text', text: `pi worker reachable at ${value.baseUrl ?? baseUrl} (busy: ${value.busy === true})${port}.` }]
        }
        const status = typeof value?.status === 'number' ? ` [HTTP ${value.status}]` : ''
        return [{ type: 'text', text: `pi worker not reachable: ${value?.error ?? 'unknown'}${value?.detail ? ` — ${value.detail}` : ''}${status}.` }]
      },
    },
    async execute(_args, exec) {
      const result = await client.health(exec.signal)
      if (result.ok === false) {
        return {
          ok: false,
          error: result.kind,
          detail: result.detail,
          ...(result.status !== undefined ? { status: result.status } : {}),
        }
      }
      return { ok: true, busy: result.busy, port: result.port, baseUrl }
    },
  }

  const promptTool = {
    name: 'pi_worker_prompt',
    description:
      "Send a prompt to the pi coding agent running on the LAN worker and block until it fully settles; returns the worker's final assistant text. Optionally override the worker's model (provider/id) and reasoning/thinking level for this prompt. IMPORTANT: the pi agent has real shell and file tools on the worker machine, so prompts actually execute commands and edit files there — treat the worker as a remote dev machine and phrase prompts accordingly. Conversation context persists across prompts for the worker process lifetime, so follow-ups like 'another' refer to the previous task; restart the worker (tmux) for a clean session. If another prompt is running the worker answers 409; this tool waits briefly for it to finish and retries once, otherwise it returns a busy error.",
    parameters: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'The prompt text to send to the pi worker agent. Must be non-empty.',
        },
        model: {
          type: 'string',
          description:
            "Optional model override for this prompt, in 'provider/id' form (for example 'anthropic/claude-sonnet-4-5'). Omit to use the worker's configured default model.",
        },
        thinking: {
          type: 'string',
          enum: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
          description:
            "Optional reasoning effort for this prompt. Omit to use the worker's configured default thinking level.",
        },
      },
      required: ['message'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', description: 'True when the prompt settled and text is the worker final answer; false on any failure.' },
          text: { type: 'string', description: "The worker's final assistant text (only on success)." },
          error: { type: 'string', description: 'Failure kind: config, unauthorized, busy, timeout, bad-request, unreachable, bad-response, or aborted (only on failure).' },
          detail: { type: 'string', description: 'Human-readable failure detail (only on failure).' },
          status: { type: 'integer', description: 'HTTP status code when the worker answered with an error (only on failure).' },
        },
      },
      render(_args, value) {
        if (value?.ok === true) {
          return [{ type: 'text', text: typeof value.text === 'string' ? value.text : String(value.text ?? '') }]
        }
        const status = typeof value?.status === 'number' ? ` [HTTP ${value.status}]` : ''
        return [{ type: 'text', text: `pi worker prompt failed: ${value?.error ?? 'unknown'}${value?.detail ? ` — ${value.detail}` : ''}${status}.` }]
      },
    },
    async execute(args, exec) {
      const message = typeof args.message === 'string' ? args.message : ''
      const options = {}
      const reqModel = typeof args.model === 'string' ? args.model.trim() : ''
      if (reqModel !== '') options.model = reqModel
      else if (defaultModel !== '') options.model = defaultModel
      const reqThinking = typeof args.thinking === 'string' ? args.thinking : ''
      if (reqThinking !== '') options.thinking = reqThinking
      else if (defaultThinking !== undefined) options.thinking = defaultThinking
      const result = await client.prompt(message, exec.signal, options)
      if (result.ok === false) {
        return {
          ok: false,
          error: result.kind,
          detail: result.detail,
          ...(result.status !== undefined ? { status: result.status } : {}),
        }
      }
      return { ok: true, text: result.text }
    },
  }

  ctx.effect(() => {
    const disposeStatus = ctx.tools.register(statusTool)
    const disposePrompt = ctx.tools.register(promptTool)
    if (ctx.logger !== undefined && typeof ctx.logger.info === 'function') {
      const source = tokenFile !== '' ? `token file ${tokenFile}` : `inline token ${maskToken(token)}`
      ctx.logger.info(`pi-local-worker: registered pi_worker_status and pi_worker_prompt for ${baseUrl} (${source})`)
    }
    return () => {
      disposeStatus()
      disposePrompt()
    }
  })
}
