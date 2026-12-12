import { describe, expect, test } from "bun:test";
import { createToolAdmissionDispatcher, isReusePrompt, ReuseFreezeState } from "../src/index";
import { StrictState } from "../src/rules/strict";
import type { ExtensionApi, ExtensionContext } from "../src/types";

function makeCtx(): { ctx: ExtensionContext; statuses: Array<[string, string | undefined]> } {
  const statuses: Array<[string, string | undefined]> = [];
  const ctx: ExtensionContext = {
    hasUI: true,
    ui: {
      async confirm() {
        return true;
      },
      setStatus(key, text) {
        statuses.push([key, text]);
      },
    },
  };
  return { ctx, statuses };
}

describe("reuse-freeze gate in tool-admission", () => {
  test("detects both raw /reuse command and expanded reuse.md marker", () => {
    expect(isReusePrompt("/reuse")).toBe(true);
    expect(isReusePrompt("  /reuse focus on tests")).toBe(true);
    expect(isReusePrompt("Enter **context-reuse mode** (frozen exploration):")).toBe(true);
    expect(isReusePrompt("/deep make it better")).toBe(false);
    expect(isReusePrompt("reuse this variable")).toBe(false);
  });

  test("blocks read/grep/bash while armed, allows ask/progress, disarms after ask tool_result", async () => {
    const handlers: Record<string, Array<(ev: Record<string, unknown>, ctx: ExtensionContext) => unknown>> = {};
    const pi: ExtensionApi = {
      on(ev: string, fn: (ev: Record<string, unknown>, ctx: ExtensionContext) => unknown) {
        (handlers[ev] ??= []).push(fn);
      },
    } as ExtensionApi;

    const strict = new StrictState(false);
    const freeze = new ReuseFreezeState();
    const dispatcher = createToolAdmissionDispatcher(strict, freeze);
    freeze.attach(pi);
    dispatcher.attach(pi);

    const { ctx, statuses } = makeCtx();

    // Before /reuse, reads are allowed.
    expect(await dispatcher.handle({ toolName: "read", input: { path: "a.ts" } }, ctx)).toBeUndefined();

    // User runs /reuse -> arms freeze.
    for (const h of handlers.input ?? []) h({ text: "/reuse" }, ctx);
    expect(freeze.frozen).toBe(true);
    expect(statuses.at(-1)).toEqual(["reuse-freeze", "REUSE (frozen)"]);

    // Exploration tools are blocked.
    for (const toolName of ["read", "grep", "glob", "find", "bash", "web_search", "eval"]) {
      const decision = await dispatcher.handle({ toolName, input: {} }, ctx);
      expect(decision?.block).toBe(true);
      expect(decision?.reason).toContain("reuse-freeze");
    }

    // ask / progress / todo stay allowed.
    for (const toolName of ["ask", "progress", "todo"]) {
      expect(await dispatcher.handle({ toolName, input: {} }, ctx)).toBeUndefined();
    }

    // Once ask returns, freeze disarms so the selected follow-up can run normally.
    for (const h of handlers.tool_result ?? []) h({ toolName: "ask" }, ctx);
    expect(freeze.frozen).toBe(false);
    expect(statuses.at(-1)).toEqual(["reuse-freeze", undefined]);
    expect(await dispatcher.handle({ toolName: "read", input: { path: "a.ts" } }, ctx)).toBeUndefined();
  });
});
