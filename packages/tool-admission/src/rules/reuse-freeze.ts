// Reuse-freeze gate: when `/reuse` runs, block new reads/exploration until `ask`
// finishes (or the turn/session ends), forcing answers strictly from warm context.

import type { AdmissionRule, ExtensionApi, ExtensionContext, ToolCallEvent } from "../types";

export const REUSE_ALLOWED_TOOLS: Record<string, true> = {
  ask: true,
  progress: true,
  todo: true,
};

const REUSE_COMMAND_RE = /^\s*\/reuse(?:\s|$)/i;
const REUSE_EXPANDED_MARKER = "Enter **context-reuse mode**";

export function isReusePrompt(text: unknown): boolean {
  if (typeof text !== "string") return false;
  return REUSE_COMMAND_RE.test(text) || text.includes(REUSE_EXPANDED_MARKER);
}

export class ReuseFreezeState {
  frozen = false;

  arm(ctx?: ExtensionContext): void {
    this.frozen = true;
    ctx?.ui?.setStatus?.("reuse-freeze", "REUSE (frozen)");
  }

  disarm(ctx?: ExtensionContext): void {
    if (!this.frozen) return;
    this.frozen = false;
    ctx?.ui?.setStatus?.("reuse-freeze", undefined);
  }

  attach(pi: ExtensionApi): void {
    pi.on("input", (event, ctx) => {
      if (isReusePrompt(event?.text)) this.arm(ctx);
      else this.disarm(ctx);
    });
    pi.on("before_agent_start", (event, ctx) => {
      if (isReusePrompt(event?.prompt)) this.arm(ctx);
    });
    pi.on("tool_result", (event, ctx) => {
      if (event?.toolName === "ask") this.disarm(ctx);
    });
    for (const ev of ["agent_end", "session_start", "session_switch"] as const) {
      pi.on(ev, (_event, ctx) => this.disarm(ctx));
    }
  }
}

export function createReuseFreezeRule(state: ReuseFreezeState): AdmissionRule {
  return {
    toolName: "*",
    async handle(event: ToolCallEvent) {
      if (!state.frozen) return undefined;
      const tool = event.toolName ?? "";
      if (REUSE_ALLOWED_TOOLS[tool]) return undefined;
      return {
        block: true,
        reason:
          `reuse-freeze blocked \`${tool}\`: /reuse mode forbids new reads or exploration. ` +
          `Work strictly from already-loaded context and present options via \`ask\`.`,
      };
    },
  };
}
