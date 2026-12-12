import { describe, expect, it } from "bun:test";
import { AdmissionDispatcher } from "../src/core";
import { learnRule } from "../src/rules/learn";
import {
  CLASSIFICATION,
  fingerprint,
  manageSkillRule,
} from "../src/rules/manage-skill";
import { subagentRule, summarizeSpawns } from "../src/rules/subagent";
import type { ExtensionContext } from "../src/types";

describe("tool-admission: manage_skill rule", () => {
  it("passes through non-create actions without UI prompt", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => {
          throw new Error("Should not prompt for non-create actions");
        },
      },
    };

    const resUpdate = await manageSkillRule.handle(
      {
        toolName: "manage_skill",
        input: { action: "update", name: "test-skill" },
      },
      ctx,
    );
    expect(resUpdate).toBeUndefined();

    const resDelete = await manageSkillRule.handle(
      {
        toolName: "manage_skill",
        input: { action: "delete", name: "test-skill" },
      },
      ctx,
    );
    expect(resDelete).toBeUndefined();
  });

  it("fails closed when hasUI is false for create action", async () => {
    const ctx: ExtensionContext = {
      hasUI: false,
      ui: {
        confirm: async () => true,
      },
    };

    const res = await manageSkillRule.handle(
      {
        toolName: "manage_skill",
        input: { action: "create", name: "new-skill" },
      },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        "Managed-skill creation for 'new-skill' requires explicit user approval in an interactive OMP session.",
    });
  });

  it("approves create action when user confirms", async () => {
    let promptedTitle = "";
    let promptedMessage = "";
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async (title, message) => {
          promptedTitle = title;
          promptedMessage = message;
          return true;
        },
      },
    };

    const input = {
      action: "create",
      name: "my-skill",
      description: "test",
      body: "test body",
    };
    const res = await manageSkillRule.handle(
      { toolName: "manage_skill", input },
      ctx,
    );
    expect(res).toBeUndefined();
    expect(promptedTitle).toBe("Approve managed skill creation?");
    expect(promptedMessage).toContain(fingerprint(input));
    expect(promptedMessage).toContain(CLASSIFICATION);
  });

  it("blocks create action with reason when user denies", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => false,
      },
    };

    const res = await manageSkillRule.handle(
      {
        toolName: "manage_skill",
        input: { action: "create", name: "bad-skill" },
      },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        "User did not approve managed-skill creation for 'bad-skill'. Use `learn` instead when the content is a fact, convention, or correction.",
    });
  });
});

describe("tool-admission: subagent (task) rule", () => {
  it("summarizes single task correctly", () => {
    const summaries = summarizeSpawns({
      task: "Fix the bug in core.ts",
      agent: "scout",
    });
    expect(summaries).toEqual([
      {
        name: "spawn 1",
        agent: "scout",
        task: "Fix the bug in core.ts",
      },
    ]);
  });

  it("summarizes array of tasks correctly", () => {
    const summaries = summarizeSpawns({
      tasks: [
        { name: "Researcher", agent: "scout", task: "Look for patterns" },
        { name: "Fixer", task: "Apply the patch" },
      ],
    });
    expect(summaries).toHaveLength(2);
    expect(summaries[0].name).toBe("Researcher");
    expect(summaries[1].agent).toBe("default");
  });

  it("fails closed when hasUI is false", async () => {
    const ctx: ExtensionContext = {
      hasUI: false,
      ui: {
        confirm: async () => true,
      },
    };

    const res = await subagentRule.handle(
      { toolName: "task", input: { task: "do work" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        "Spawning 1 subagent requires explicit user approval in an interactive OMP session.",
    });
  });

  it("approves when user confirms", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
      },
    };

    const res = await subagentRule.handle(
      { toolName: "task", input: { task: "do work" } },
      ctx,
    );
    expect(res).toBeUndefined();
  });

  it("blocks when user denies", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => false,
      },
    };

    const res = await subagentRule.handle(
      { toolName: "task", input: { task: "do work" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        "User did not approve the subagent spawn. Continue in the current agent or ask again only if delegation is necessary.",
    });
  });
});

describe("tool-admission: learn rule", () => {
  it("fails closed when hasUI is false", async () => {
    const ctx: ExtensionContext = {
      hasUI: false,
      ui: {
        confirm: async () => true,
      },
    };

    const res = await learnRule.handle(
      { toolName: "learn", input: { memory: "Important fact" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        "Calling `learn` requires explicit user confirmation in an interactive session.",
    });
  });

  it("supports select -> Approve", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async () => "Approve",
      },
    };

    const res = await learnRule.handle(
      { toolName: "learn", input: { memory: "Good memory" } },
      ctx,
    );
    expect(res).toBeUndefined();
  });

  it("shows the proposed memory and context in the select title detail", async () => {
    let title = "";
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async (t: string) => {
          title = t;
          return "Approve";
        },
      },
    };

    await learnRule.handle(
      { toolName: "learn", input: { memory: "Good memory", context: "why" } },
      ctx,
    );
    const lines = title.split(/\r?\n/);
    expect(lines[0]).toBe("Review proposed learning:");
    expect(lines).toContain("Good memory");
    expect(lines).toContain("Context: why");
  });

  it("supports select -> Revise text with editor", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async () => "Revise text",
        editor: async (_title, initial) => `${initial} (revised with context)`,
      },
    };

    const res = await learnRule.handle(
      { toolName: "learn", input: { memory: "Original memory statement" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        'User revised the memory to:\n"Original memory statement (revised with context)"\n\nPlease re-issue the `learn` tool call with this exact revised memory string.',
    });
  });

  it("supports select -> Suggest a change with guidance", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async () => "Suggest a change",
        input: async () => "Keep the file path, drop the preamble.",
      },
    };

    const res = await learnRule.handle(
      { toolName: "learn", input: { memory: "Original memory statement" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        'User did not approve this memory and gave guidance instead:\n"Keep the file path, drop the preamble."\n\nProposed memory was:\n"Original memory statement"\n\nRewrite the memory to follow that guidance and re-issue the `learn` tool call. Do not ask for confirmation first.',
    });
  });

  it("blocks when the suggestion prompt is cancelled", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async () => "Suggest a change",
        input: async () => undefined,
      },
    };

    const res = await learnRule.handle(
      { toolName: "learn", input: { memory: "Original memory statement" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason: "User cancelled the suggestion.",
    });
  });

  it("supports select -> Save as Note instead with custom target", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async () => "Save as Note instead",
        input: async () => "~/Notes/omp/cache.md",
      },
    };

    const res = await learnRule.handle(
      {
        toolName: "learn",
        input: { memory: "Prompt cache expires in 5 minutes." },
      },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason:
        'User requested saving this as a durable reference note (target: ~/Notes/omp/cache.md) instead of agent memory.\nProposed content:\n"Prompt cache expires in 5 minutes."\n\nPlease write this to the appropriate file under ~/Notes/ rather than calling learn.',
    });
  });

  it("supports select -> Deny", async () => {
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
        select: async () => "Deny",
      },
    };

    const res = await learnRule.handle(
      { toolName: "learn", input: { memory: "Wrong fact" } },
      ctx,
    );
    expect(res).toEqual({
      block: true,
      reason: "User denied the `learn` tool call.",
    });
  });

  it("falls back to confirm when select is unavailable", async () => {
    const ctxApprove: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
      },
    };

    const resApprove = await learnRule.handle(
      { toolName: "learn", input: { memory: "Confirmed memory" } },
      ctxApprove,
    );
    expect(resApprove).toBeUndefined();

    const ctxDeny: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => false,
      },
    };

    const resDeny = await learnRule.handle(
      { toolName: "learn", input: { memory: "Denied memory" } },
      ctxDeny,
    );
    expect(resDeny).toEqual({
      block: true,
      reason:
        "User denied the `learn` tool call. If the user provided feedback or prefers this as a note in ~/Notes/, follow their instruction.",
    });
  });
});

describe("tool-admission: AdmissionDispatcher", () => {
  it("dispatches to registered rules and ignores unregistered tools", async () => {
    const dispatcher = new AdmissionDispatcher();
    dispatcher.register(manageSkillRule);
    dispatcher.register(subagentRule);
    dispatcher.register(learnRule);

    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => true,
      },
    };

    // Unregistered tool passes through
    const readRes = await dispatcher.handle(
      { toolName: "read", input: { path: "foo.txt" } },
      ctx,
    );
    expect(readRes).toBeUndefined();

    const bashRes = await dispatcher.handle(
      { toolName: "bash", input: { command: "ls" } },
      ctx,
    );
    expect(bashRes).toBeUndefined();
  });
});
