# ADR-008: The runtime runner boots N app instances and one shared acquirer

- **Status:** Accepted
- **Date:** 2026-12-11
- **Related Intention / BDR:** `intention/003-durable-jobs-and-run-signature.md#J1`–`#J9` · `BDR-014` · `ADR-002`

## Context

The runner booted one app process that started its own in-process acquirer. Overlapping workers, lease loss, crash loops, graceful drain, and a shared limiter cannot be observed with one process, and an acquirer that dies with its app would lose the charges a second instance must look up.

## Decision

1. `runtime.services` (config) lists processes booted before the app, each with `start`, `env`, and `health`; here the standalone sandbox acquirer (`app/acquirer.ts`, `ACQUIRER_SLOW_MS`).
2. `runtime.instances` boots N copies of `runtime.start` with the same `{tmp}` and therefore one `DB_PATH`. `{port}` is allocated per instance; every instance gets `INSTANCE_ID=app-a|app-b|…`, `RUN_ID`, and `APP_COMMIT` from the runner, and `ACQUIRER_URL` points at the shared service.
3. Scenarios receive `ctx.instances[i]` with `baseUrl`, `instanceId`, `pause()` (SIGSTOP), `resume()` (SIGCONT), `kill()` (SIGKILL), `stop()` (SIGTERM, waits for exit), `start()` (re-spawn and wait for health), and `ctx.api(..., { instance })`. After every scenario the runner resumes and restarts instances so the next scenario sees the full fleet.
4. All requests from the runner carry `x-run-id`; the runner's own spans carry role `runner`.
5. The harness stays app-agnostic (`ADR-002`): it only spawns argv from the config and sends POSIX signals.

## Options Rejected

1. **Docker Compose replicas in the runner** — slower, needs a daemon, and hides SIGSTOP/SIGKILL timing.
2. **Simulate two workers inside one process** — shares memory, so it cannot catch per-process state bugs.

## Confirmation (Layer 1 / Layer 4 Check)

`harness/verify/verify.test.ts` covers slot filling and multi-instance config; runtime journeys `003-durable-jobs#J1`–`#J9` exercise every control.
