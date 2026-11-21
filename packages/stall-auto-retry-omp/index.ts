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

const STALL_RE = /stream stall/i;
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

function isStallKill(message: unknown): boolean {
  if (typeof message !== "object" || message === null) return false;
  const m = message as AssistantLike;
  if (m.role !== "assistant") return false;
  if (m.stopReason !== "error") return false;
  return typeof m.errorMessage === "string" && STALL_RE.test(m.errorMessage);
}

const RESUME_CONTEXT =
  "The previous assistant turn ended because the provider stream stalled " +
  "(no stream events arrived before the idle timeout). Resume the turn from " +
  "where it stopped; do not repeat tool calls that already returned results.";

export default function stallAutoRetry(pi: ExtensionAPI): void {
  const cfg = loadConfig();
  log(`loaded (enabled=${cfg.enabled}, maxAutoRetries=${cfg.maxAutoRetries})`);
  if (!cfg.enabled) return;

  const attempts = new Map<string, number>();

  pi.on("session_stop", (event, ctx) => {
    const session = event.session_id ?? "default";
    if (!isStallKill(event.last_assistant_message)) {
      if (attempts.delete(session)) log(`${session}: saga reset (non-stall settle)`);
      return undefined;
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
    log(`${session}: stall detected, requesting continuation ${used}/${cfg.maxAutoRetries}`);
    return {
      continue: true,
      additionalContext: `${RESUME_CONTEXT} (automatic stall recovery ${used}/${cfg.maxAutoRetries}).`,
    };
  });
}
