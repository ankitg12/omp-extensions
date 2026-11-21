import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

/**
 * stall-auto-retry-omp
 *
 * OMP aborts a provider stream that goes silent past
 * `providers.streamIdleTimeoutSeconds` and auto-continues the turn, but stops
 * after STREAM_STALL_CONTINUE_MAX_RETRIES (3, hard-coded in turn-recovery.ts).
 * The fourth stall lands on the user as a red "Request failed" box.
 *
 * This extension hooks `session_stop` and keeps requesting continuation turns
 * for stall-killed settles, up to STALL_AUTO_RETRY_MAX per stall saga, so a
 * flapping provider recovers without a manual Retry press.
 *
 * Deliberately stall-only: user-initiated stops (Escape, stopReason "aborted"
 * with no provider error) reset the counter and are never continued.
 */

const STALL_RE = /stream stall/i;
const STALL_AUTO_RETRY_MAX = 10;

const RESUME_CONTEXT =
  "The previous assistant turn ended because the provider stream stalled " +
  "(no stream events arrived before the idle timeout). Resume the turn from " +
  "where it stopped; do not repeat tool calls that already returned results.";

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

export default function stallAutoRetry(pi: ExtensionAPI): void {
  const attempts = new Map<string, number>();

  pi.on("session_stop", (event, ctx) => {
    const session = event.session_id ?? "default";
    if (!isStallKill(event.last_assistant_message)) {
      attempts.delete(session);
      return undefined;
    }
    const used = (attempts.get(session) ?? 0) + 1;
    if (used > STALL_AUTO_RETRY_MAX) {
      attempts.delete(session);
      try {
        ctx.ui.notify(
          `stall-auto-retry: gave up after ${STALL_AUTO_RETRY_MAX} automatic continuations; manual Retry is yours.`,
          "warning",
        );
      } catch {
        /* notify is best-effort */
      }
      return undefined;
    }
    attempts.set(session, used);
    return {
      continue: true,
      additionalContext: `${RESUME_CONTEXT} (automatic stall recovery ${used}/${STALL_AUTO_RETRY_MAX}).`,
    };
  });
}
