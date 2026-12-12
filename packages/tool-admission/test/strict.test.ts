import { describe, expect, it } from "bun:test";
import toolAdmission, { createToolAdmissionDispatcher } from "../src/index";
import { ALLOW, DENY, StrictState, defaultConfigPath, readStrictConfig } from "../src/rules/strict";
import type { ExtensionApi, ExtensionContext } from "../src/types";

const ui = (choice?: string, calls = { n: 0 }): ExtensionContext => ({
  hasUI: true,
  ui: {
    confirm: async () => false,
    input: async () => "wrong file",
    select: async () => {
      calls.n++;
      return choice;
    },
  },
});

describe("strict mode", () => {
  it("off: no prompt", async () => {
    const d = createToolAdmissionDispatcher(new StrictState(false));
    const c = { n: 0 };
    expect(await d.handle({ toolName: "read", input: {} }, ui(DENY, c))).toBeUndefined();
    expect(c.n).toBe(0);
  });

  it("native approval prompts for every call and denies dismissal", async () => {
    const d = createToolAdmissionDispatcher(new StrictState(true));
    const prompts: Array<{ compact: string; full: string }> = [];
    let answer: "once" | "session" | "deny" = "once";
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => false,
        approve: async (prompt) => {
          prompts.push(prompt);
          return answer;
        },
      },
    };
    const event = { toolName: "bash", input: { command: "printf hi" } };
    expect(await d.handle(event, ctx)).toBeUndefined();
    expect(await d.handle(event, ctx)).toBeUndefined();
    expect(prompts).toHaveLength(2);
    expect(prompts[0].compact).toContain("printf hi");
    expect(prompts[0].full).toContain("printf hi");
    answer = "deny";
    expect((await d.handle(event, ctx))?.block).toBe(true);
    answer = "session";
    expect((await d.handle(event, ctx))?.block).toBe(true);
  });

  it("toggles session supervision without inherited exceptions", () => {
    const state = new StrictState(false, ["todo"]);
    expect(state.command("toggle")).toContain("ON");
    expect(state.allow.size).toBe(0);
    expect(state.command("toggle")).toContain("OFF");
    state.command("allow grep");
    expect(state.command("on")).toContain("ON");
    expect(state.allow.size).toBe(0);
  });

  it("registers a shortcut that toggles the same gate as the command", async () => {
    let gate: Parameters<ExtensionApi["on"]>[1] | undefined;
    let shortcut: ((ctx: ExtensionContext) => Promise<void> | void) | undefined;
    const pi: ExtensionApi = {
      on: (_event, handler) => { gate = handler; },
      registerShortcut: (key, options) => {
        expect(key).toBe("ctrl+alt+s");
        shortcut = options.handler;
      },
    };
    const fs = require("node:fs");
    const dir = fs.mkdtempSync(`${require("node:os").tmpdir()}/strict-shortcut-`);
    const configPath = `${dir}/tool-admission.yml`;
    fs.writeFileSync(configPath, "strict:\n  enabled: false\n");
    const previous = process.env.OMP_TOOL_ADMISSION_CONFIG;
    try {
      process.env.OMP_TOOL_ADMISSION_CONFIG = configPath;
      toolAdmission(pi);
    } finally {
      if (previous === undefined) delete process.env.OMP_TOOL_ADMISSION_CONFIG;
      else process.env.OMP_TOOL_ADMISSION_CONFIG = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const statuses: Array<string | undefined> = [];
    const ctx: ExtensionContext = {
      hasUI: true,
      ui: {
        confirm: async () => false,
        approve: async () => "deny",
        setStatus: (_key, value) => statuses.push(value),
      },
    };
    expect(shortcut).toBeDefined();
    expect(gate).toBeDefined();
    await shortcut!(ctx);
    expect(statuses.at(-1)).toBe("SUPERVISE");
    expect((await gate!({ toolName: "grep", input: {} }, ctx))?.block).toBe(true);
    await shortcut!(ctx);
    expect(statuses.at(-1)).toBeUndefined();
    expect(await gate!({ toolName: "grep", input: {} }, ctx)).toBeUndefined();
  });

  it("on: deny blocks", async () => {
    const d = createToolAdmissionDispatcher(new StrictState(true));
    const r = await d.handle({ toolName: "write", input: { path: "x" } }, ui(DENY));
    expect(r?.block).toBe(true);
  });

  it("whitelisted tool passes without prompt", async () => {
    const d = createToolAdmissionDispatcher(new StrictState(true, ["read"]));
    const c = { n: 0 };
    expect(await d.handle({ toolName: "read" }, ui(DENY, c))).toBeUndefined();
    expect(c.n).toBe(0);
  });

  it("allow passes but never changes whitelist; deny carries reason", async () => {
    const s = new StrictState(true);
    const d = createToolAdmissionDispatcher(s);
    expect(await d.handle({ toolName: "bash" }, ui(ALLOW))).toBeUndefined();
    expect(s.allow.size).toBe(0);
    const r = await d.handle({ toolName: "bash" }, ui(DENY));
    expect(r?.reason).toContain("wrong file");
  });

  it("no UI fails closed", async () => {
    const d = createToolAdmissionDispatcher(new StrictState(true));
    const r = await d.handle(
      { toolName: "read" },
      { hasUI: false, ui: { confirm: async () => true } },
    );
    expect(r?.block).toBe(true);
  });

  it("command toggles and edits whitelist", () => {
    const s = new StrictState();
    s.command("on");
    s.command("allow read, grep");
    s.command("deny grep");
    expect(s.enabled).toBe(true);
    expect([...s.allow]).toEqual(["read"]);
    expect(s.command("off")).toContain("OFF");
  });

  it("config: projects scope, allow merge, env override", () => {
    const fs = require("node:fs");
    const dir = fs.mkdtempSync(`${require("node:os").tmpdir()}/strict-`);
    try {
      const cfg = `${dir}/tool-admission.yml`;
      fs.writeFileSync(cfg, `strict:\n  enabled: true\n  projects:\n    - ${dir}/oci-qa\n  allow:\n    - todo\n`);
      const off = `${dir}/off.yml`;
      fs.writeFileSync(off, `strict:\n  enabled: false\n  projects: [${dir}/oci-qa]\n`);
      expect(StrictState.load(`${dir}/oci-qa`, {}, off).enabled).toBe(false);
      const all = `${dir}/all.yml`;
      fs.writeFileSync(all, "strict:\n  enabled: true\n");
      expect(StrictState.load(`${dir}/anywhere`, {}, all).enabled).toBe(true);
      const inside = StrictState.load(`${dir}/oci-qa/sub`, { OMP_STRICT_ALLOW: "grep" }, cfg);
      expect(inside.enabled).toBe(true);
      expect([...inside.allow]).toEqual(["grep", "todo"]);
      expect(StrictState.load(`${dir}/oci-qa-other`, {}, cfg).enabled).toBe(false);
      expect(StrictState.load(`${dir}/elsewhere`, {}, cfg).enabled).toBe(false);
      expect(StrictState.load(`${dir}/oci-qa`, { OMP_STRICT: "0" }, cfg).enabled).toBe(false);
      expect(readStrictConfig(all)).toEqual({ enabled: true, projects: [], allow: [] });
      fs.writeFileSync(all, "{}\n");
      expect(readStrictConfig(all)).toEqual({ enabled: false, projects: [], allow: [] });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("requires YAML configuration without a JSON fallback", () => {
    const fs = require("node:fs");
    const dir = fs.mkdtempSync(`${require("node:os").tmpdir()}/strict-missing-`);
    try {
      fs.writeFileSync(`${dir}/tool-admission.json`, '{"strict":{"enabled":true}}');
      expect(() => readStrictConfig(`${dir}/tool-admission.yml`)).toThrow("failed to load");
      expect(defaultConfigPath({})).toEndWith("/.omp/agent/tool-admission.yml");
      expect(defaultConfigPath({ OMP_TOOL_ADMISSION_CONFIG: `${dir}/custom.yml` })).toBe(`${dir}/custom.yml`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed YAML and invalid configuration", () => {
    const fs = require("node:fs");
    const dir = fs.mkdtempSync(`${require("node:os").tmpdir()}/strict-invalid-`);
    const cfg = `${dir}/tool-admission.yml`;
    try {
      for (const text of [
        "strict: [\n", "null\n", "[]\n", "other: true\n", "strict: null\n",
        "strict: []\n", "strict:\n  unknown: true\n", "strict:\n  enabled: 'true'\n",
        "strict:\n  projects: wrong\n", "strict:\n  projects: [42]\n",
        "strict:\n  allow: wrong\n", "strict:\n  allow: [42]\n",
      ]) {
        fs.writeFileSync(cfg, text);
        expect(() => readStrictConfig(cfg)).toThrow();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("logs strict block and plain allow", async () => {
    const lines: string[] = [];
    const d = createToolAdmissionDispatcher(new StrictState(true, ["read"]));
    d.log = (m) => lines.push(m);
    await d.handle({ toolName: "read", toolCallId: "a" }, ui(DENY));
    await d.handle({ toolName: "write", toolCallId: "b" }, ui(DENY));
    expect(lines[0]).toContain("tool=read id=a decision=allow");
    expect(lines[1]).toContain("tool=write id=b stage=strict decision=block");
  });

  it("prompt lists absolute clickable paths", () => {
    const { summarizeInput } = require("../src/rules/strict");
    const s = summarizeInput({ pattern: "x", path: "scripts/a.py:10-20;/etc/b.conf" }, "/repo");
    expect(s).toContain("→ /repo/scripts/a.py");
    expect(s).toContain("→ /etc/b.conf");
    expect(summarizeInput({ path: "local://x.md" }, "/repo")).not.toContain("→");
  });

  it("env sets defaults", () => {
    const s = StrictState.fromEnv({ OMP_STRICT: "1", OMP_STRICT_ALLOW: "todo,ask" });
    expect(s.enabled).toBe(true);
    expect(s.allow.has("ask")).toBe(true);
  });
});
