import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * stall-auto-retry-omp
 *
 * OMP aborts a provider stream that goes silent past
 * `providers.streamIdleTimeoutSeconds` and auto-continues the turn, but stops
 * after STREAM_STALL_CONTINUE_MAX_RETRIES (3, hard-coded in turn-recovery.ts).
 * The fourth stall lands on the user as a red "Request failed" box.
 *
 * This extension hooks `session_stop` and keeps requesting continuation turns
 * for stall-killed settles, up to `maxAutoRetries` per stall saga, so a
 * flapping provider recovers without a manual Retry press.
 *
 * Deliberately stall-only: user-initiated stops (Escape, stopReason "aborted"
 * with no provider error) reset the counter and are never continued.
 *
 * Config: ~/.omp/agent/stall-auto-retry.json (all keys optional)
 *   { "enabled": true, "maxAutoRetries": 10 }
 * Log: ~/.omp/logs/stall-auto-retry.log
 */

// Covers BOTH watchdog aborts (openai-responses.ts):
// idle:  "… stream stalled while waiting for the next event"   (≈ line 1055)
// first: "… stream timed out while waiting for the first event" (FIRST_EVENT_TIMEOUT_MESSAGE)
const STALL_RE = /stream (stalled|timed out) while waiting for the (next|first) event/i;
const CONFIG_PATH = join(homedir(), ".omp", "agent", "stall-auto-retry.json");
const LOG_PATH = join(homedir(), ".omp", "logs", "stall-auto-retry.log");

type ExtConfig = { enabled: boolean; maxAutoRetries: number };

function loadConfig(): ExtConfig {
  const defaults: ExtConfig = { enabled: true, maxAutoRetries: 10 };
  try {
    if (!existsSync(CONFIG_PATH)) return defaults;
    const parsed = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Record<string, unknown>;
    return {
      enabled: typeof parsed.enabled === "boolean" ? parsed.enabled : true,
      maxAutoRetries:
        typeof parsed.maxAutoRetries === "number" && parsed.maxAutoRetries >= 0
          ? Math.floor(parsed.maxAutoRetries)
          : 10,
    };
  } catch {
    return defaults;
  }
}

function log(line: string): void {
  try {
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${line}\n`);
  } catch {
    /* logging is best-effort */
  }
}

type AssistantLike = {
  role?: unknown;
  stopReason?: unknown;
  errorMessage?: unknown;
};

function stallKind(message: unknown): "idle" | "first-event" | null {
  if (typeof message !== "object" || message === null) return null;
  const m = message as AssistantLike;
  if (m.role !== "assistant") return null;
  if (m.stopReason !== "error") return null;
  if (typeof m.errorMessage !== "string" || !STALL_RE.test(m.errorMessage)) return null;
  return /first event/i.test(m.errorMessage) ? "first-event" : "idle";
}

// Same recovery for both watchdog aborts; the kind only tunes the diagnosis.
// idle stalls point at the network (retry same model); repeated first-event
// stalls point at the provider/model (escalate: switch model).
const RESUME_CONTEXT_IDLE =
  "The previous assistant turn ended because the provider stream went silent " +
  "mid-response (idle timeout). Resume the turn from " +
  "where it stopped; do not repeat tool calls that already returned results.";
const RESUME_CONTEXT_FIRST_EVENT =
  "The previous assistant turn ended because the provider produced no first " +
  "event within the first-event timeout. Resume the turn from " +
  "where it stopped; do not repeat tool calls that already returned results.";

export default function stallAutoRetry(pi: ExtensionAPI): void {
  const cfg = loadConfig();
  log(`loaded (enabled=${cfg.enabled}, maxAutoRetries=${cfg.maxAutoRetries})`);
  if (!cfg.enabled) return;

  const attempts = new Map<string, number>();
  const lastModel = new Map<string, string>();

  pi.on("session_stop", (event, ctx) => {
    const session = event.session_id ?? "default";
    const kind = stallKind(event.last_assistant_message);
    if (kind === null) {
      if (attempts.delete(session)) log(`${session}: saga reset (non-stall settle)`);
      return undefined;
    }
    // A model switch (e.g. session-governor stall-escalate rule) means the failing
    // model was retired: the replacement deserves a fresh retry budget.
    const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown";
    if (lastModel.get(session) !== model) {
      lastModel.set(session, model);
      if (attempts.delete(session)) log(`${session}: saga reset (model switch to ${model})`);
    }
    const used = (attempts.get(session) ?? 0) + 1;
    if (used > cfg.maxAutoRetries) {
      attempts.delete(session);
      log(`${session}: cap reached (${cfg.maxAutoRetries}); handing back to user`);
      try {
        ctx.ui.notify(
          `stall-auto-retry: gave up after ${cfg.maxAutoRetries} automatic continuations; manual Retry is yours.`,
          "warning",
        );
      } catch {
        /* notify is best-effort */
      }
      return undefined;
    }
    attempts.set(session, used);
    log(`${session}: ${kind} stall detected, requesting continuation ${used}/${cfg.maxAutoRetries}`);
    return {
      continue: true,
      additionalContext: `${kind === "first-event" ? RESUME_CONTEXT_FIRST_EVENT : RESUME_CONTEXT_IDLE} (automatic stall recovery ${used}/${cfg.maxAutoRetries}).`,
    };
  });
}
