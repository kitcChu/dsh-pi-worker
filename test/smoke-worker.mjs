#!/usr/bin/env node
/**
 * Smoke test for a single pi worker: GET /health, then a trivial POST /prompt
 * round-trip. Reuses the bundle's WorkerClient verbatim, so this exercises the
 * exact code path the installed plugin uses.
 *
 * Usage:
 *   node test/smoke-worker.mjs <name> <baseUrl> <token> [timeoutMs]
 *   e.g. node test/smoke-worker.mjs my-worker http://192.0.2.10:8900 <token> 120000
 *
 * Exit code 0 = smoke OK, 1 = smoke failed, 2 = bad usage.
 */
import { WorkerClient } from '../client.js'

const [, , name, baseUrl, token, timeoutArg] = process.argv
if (!name || !baseUrl || !token) {
  console.error('usage: node test/smoke-worker.mjs <name> <baseUrl> <token> [timeoutMs]')
  process.exit(2)
}

const timeoutMs = timeoutArg && Number.isFinite(Number(timeoutArg)) ? Number(timeoutArg) : 120_000
const client = new WorkerClient({ baseUrl, token, timeoutMs })
const ac = new AbortController()
const signal = ac.signal

let failures = 0
const line = (ok, label, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} :: ${label}${detail ? `  (${detail})` : ''}`)
  if (!ok) failures += 1
}

console.log(`# smoke test: ${name} @ ${baseUrl} (prompt timeout ${timeoutMs} ms)`)

// 1. health — read-only, and it validates the bearer token.
const health = await client.health(signal)
if (!health.ok) {
  line(false, 'health', `${health.kind}: ${health.detail}`)
if (health.kind === 'unauthorized') {
    console.log('  hint: the worker rejected the token — confirm the bearer token for this worker.')
  } else if (health.kind === 'unreachable') {
    console.log('  hint: confirm the worker address/port and that the pi worker bridge is running.')
  }
  console.log(`\nSMOKE FAILED: ${name}`)
  process.exit(1)
}
line(
  true,
  'health reachable',
  `busy=${health.busy}${health.port !== undefined ? ` port=${health.port}` : ''}`,
)

// 2. trivial prompt round-trip — blocks until pi settles.
console.log('  -> sending trivial prompt, blocking until pi settles...')
const prompt = await client.prompt('Reply with exactly: SMOKE_OK', signal)
if (!prompt.ok) {
  line(false, 'prompt round-trip', `${prompt.kind}: ${prompt.detail}`)
} else if (typeof prompt.text !== 'string' || prompt.text.trim() === '') {
  line(false, 'prompt round-trip', 'returned empty text')
} else {
  const verbatim = prompt.text.includes('SMOKE_OK')
  line(
    true,
    'prompt round-trip',
    `text=${JSON.stringify(prompt.text.trim().slice(0, 120))}${verbatim ? ' [marker OK]' : ' [marker not verbatim]'}`,
  )
}

// 3. health reports model/thinking (worker v0.3.0+).
if (typeof health.model === 'string' && typeof health.thinking === 'string') {
  line(true, 'health model/thinking', `model=${health.model} thinking=${health.thinking}`)
} else {
  line(false, 'health model/thinking', 'fields missing (worker older than v0.3.0?)')
}

console.log(
  failures === 0 ? `\nSMOKE OK: ${name}` : `\nSMOKE FAILED: ${name} (${failures} check(s) failed)`,
)
process.exit(failures === 0 ? 0 : 1)