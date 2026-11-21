# stall-auto-retry-omp

Auto-continue turns killed by either stream watchdog abort, past OMP's built-in cap.

## Why

OMP aborts a provider stream that goes silent past
`providers.streamIdleTimeoutSeconds` (10s in this setup) and auto-continues
the turn — but stops after `STREAM_STALL_CONTINUE_MAX_RETRIES` (3, hard-coded
in `packages/coding-agent/src/session/turn-recovery.ts` of `can1357/oh-my-pi`
v19.0.1). The fourth consecutive stall lands as a red "Request failed" box
with a manual Retry button.

Both watchdog kills are covered: idle stalls ("stream stalled while waiting
for the next event") and failed-to-start streams ("stream timed out while
waiting for the first event", `providers.streamFirstEventTimeoutSeconds`).
Same retry policy for both; the log labels which kind fired.

No `retry.*` setting reroutes stall aborts into the provider retry chain, so
this extension hooks `session_stop` and keeps requesting continuation turns
for stall-killed settles, up to 10 per stall saga.

## Behavior

- Stall settle → continuation turn with resume context; counter per session.
- Any non-stall settle resets the counter (user stops are never continued).
- A model switch resets the counter too: paired with session-governor's
  `stall_streak` rule, the replacement model gets a fresh retry budget.
- Past `maxAutoRetries`, hands back to the user with a UI warning.

## Config

`~/.omp/agent/stall-auto-retry.json` (all keys optional):

```json
{ "enabled": true, "maxAutoRetries": 10 }
```

## Log

Every load, stall detection, continuation, reset, and cap event appends to
`~/.omp/logs/stall-auto-retry.log` — including a `loaded` line at session
start, which proves the extension is active.

- Stall-only: matches assistant messages with `stopReason: "error"` and
  `/stream stall/i` in the error text.
- User-initiated stops (Escape, `stopReason: "aborted"` with no provider
  error) reset the counter and are **never** continued.
- Any non-stall settle resets the counter.
- After 10 automatic continuations it stops with a warning notification and
  hands control back.

## Install

Single-file drop-in (no runtime imports, type-only otherwise):

```sh
cp packages/stall-auto-retry-omp/index.ts ~/.omp/agent/extensions/stall-auto-retry-omp.ts
```

Takes effect on the next session start (extensions load at startup).
