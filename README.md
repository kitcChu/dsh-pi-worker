# dsh-pi-worker

Client side of the **pi-local-worker** LAN bridge (server:
[github.com/kitcChu/pi-local-worker](https://github.com/kitcChu/pi-local-worker)).
Registers two DSH tools that talk to a `pi` coding agent running on a LAN
worker over HTTP:

> **Hand-in-hand.** This client and the [pi-local-worker](https://github.com/kitcChu/pi-local-worker)
> server were developed together as two halves of one system: the server runs a
> `pi` coding agent inside a LAN worker and exposes it over HTTP, while this
> plugin is the DSH-side client that calls it. They share one HTTP contract
> (`GET /health`, `POST /prompt` with optional `model` / `thinking`), so a
> change on one side must be mirrored on the other. Use — and version — them in
> lockstep.

| tool | endpoint | behavior |
| --- | --- | --- |
| `pi_worker_status` | `GET /health` | worker alive? busy? port |
| `pi_worker_prompt` | `POST /prompt` | blocks until the pi agent settles; returns the final assistant text |

## Semantics

1. **One prompt at a time.** The server serializes; overlapping calls get
   `409`. This plugin polls `/health` (up to `busyWaitMs`) and retries once
   before reporting `busy`.
2. **The pi agent has real shell/file tools on the worker machine.** Prompts
   like "fix the tests" actually execute. Treat the worker as a remote dev
   machine.
3. **Conversation history accumulates in the worker process.** "another"
   after a counting task means "count again". Restart the worker (tmux) for
   a clean session.
4. **Final text only.** No streaming. Server-side prompt timeout is 10 min
   (`504`); the client timeout defaults to 11 min.

## Install

This directory is a DSH bundle. Install it into your profile with the
`plugin_manager` tool (`install_bundle` pointing at this directory), then
configure `cordis.patch.yml` (below) and re-enable the plugin row.

Requires DSH `^0.3.0-rc.4` (declared in `engines.dsh`). On a 0.3.x DSH the
plugin's tool definitions are unchanged; only the version gate needed widening.

## Configuration

`cordis.patch.yml` ships with safe defaults and **no token**:

| key | default | meaning |
| --- | --- | --- |
| `baseUrl` | `http://127.0.0.1:8900` | worker origin |
| `token` | `''` | inline bearer token |
| `tokenFile` | `''` | read the token from a file (wins over `token`) |
| `timeoutMs` | `660000` | client timeout for `/prompt` |
| `busyWaitMs` | `90000` | on `409`, how long to wait for the worker, then retry once |
| `busyPollMs` | `3000` | `/health` poll interval while waiting |

The deployed worker requires the Bearer token on **both** `/health` and
`/prompt`, so the plugin sends it on every request.

## Security

The bearer token is the only gate to a real shell on the worker machine.
This repo ships with **no token**. Set yours locally — prefer `tokenFile`
pointing at a gitignored file such as `.worker-token` — and never commit a
real token to a public repository.

## Operating the worker (on the worker machine)

```bash
tmux attach -t pi-worker          # watch it live
# restart with clean session:
tmux kill-session -t pi-worker
tmux new-session -d -s pi-worker \
  "PI_LOCAL_WORKER_TOKEN=$(cat <pi-local-worker-dir>/.worker-token) \
   pi --mode rpc --no-session -e <pi-local-worker-dir> \
   --provider headroom --model router"
```

## Smoke test

```bash
node test/smoke-worker.mjs <name> <baseUrl> <token> [timeoutMs]
```

Pass the token as an argument (never hardcode it). Exit code 0 = smoke OK,
1 = smoke failed, 2 = bad usage.

## Not included (server-side feature requests)

`GET /events` (SSE), `POST /abort`, multi-session routing, request queue.
