import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import toolOutputLines, { limitResult, loadLimits, parseCommand, type Context, type Result } from "./limit.ts";


describe("explicit reads and settings notifications", () => {
  test("agent mode permission inherits and validates per-tool settings", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-mode-"));
    try {
      const path = join(dir, "settings.json");
      await writeFile(path, JSON.stringify({ maxLines: 10, maxPreviewChars: 2000, allowAgentMode: true, tools: { read: { allowAgentMode: false } } }));
      expect((await loadLimits(path, "read")).allowAgentMode).toBe(false);
      expect((await loadLimits(path, "bash")).allowAgentMode).toBe(true);
      await writeFile(path, JSON.stringify({ maxLines: 10, maxPreviewChars: 2000, allowAgentMode: "true" }));
      expect((await loadLimits(path, "read")).allowAgentMode).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("agent modes are opt-in, per-call, and retain the user's limits", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-mode-"));
    try {
      const path = join(dir, "settings.json");
      const settings = { maxLines: 5, maxPreviewChars: 10000, longLines: "wrap", lineWidth: 40, allowAgentMode: true };
      await writeFile(path, JSON.stringify(settings));
      type Call = { toolName: string; toolCallId: string; input: { path: string } };
      type HookResult = { input?: { path: string }; block?: boolean; reason?: string; content?: { text: string }[]; additionalContext?: string } | undefined;
      const handlers: Record<string, (...args: never[]) => Promise<HookResult>> = {};
      toolOutputLines({ on: ((name: string, handler: (...args: never[]) => Promise<HookResult>) => { handlers[name] = handler; }) as never }, path);
      const enabledPrompt = await handlers.before_agent_start({ systemPrompt: "base" } as never);
      expect(JSON.stringify(enabledPrompt)).toContain(":wrap or :truncate");
      const invokeCall = (call: Call) => handlers.tool_call(call as never, { cwd: dir } as never);
      const ctx = { sessionManager: { saveArtifact: async () => "7" } };
      const text = "x".repeat(120);
      const truncate = await invokeCall({ toolName: "read", toolCallId: "a", input: { path: "/x:1-1:raw:truncate" } });
      const wrap = await invokeCall({ toolName: "read", toolCallId: "b", input: { path: "/x:1-1:raw:wrap" } });
      expect(truncate!.input!.path).toBe("/x:1-1:raw");
      expect(wrap!.input!.path).toBe("/x:1-1:raw");
      const event = { toolName: "read", input: { path: "/x:1-1:raw" }, content: [{ type: "text", text }] };
      const wrapped = await handlers.tool_result({ ...event, toolCallId: "b" } as never, ctx as never);
      expect(wrapped?.content).toBeUndefined();
      expect(wrapped!.additionalContext).toContain("allowAgentMode=true");
      expect(wrapped!.additionalContext).toContain(":wrap or :truncate");
      const truncated = await handlers.tool_result({ ...event, toolCallId: "a" } as never, ctx as never);
      expect(truncated!.content![0].text).toContain(`${"x".repeat(39)}…`);
      expect(rows(truncated!.content![0].text, 40)).toBeLessThanOrEqual(5);
      expect(await handlers.tool_result(event as never, ctx as never)).toBeUndefined();
      await writeFile(path, JSON.stringify({ ...settings, allowAgentMode: false }));
      const literal = join(dir, "file:wrap");
      await writeFile(literal, "literal file");
      expect(await invokeCall({ toolName: "read", toolCallId: "literal", input: { path: literal } })).toBeUndefined();
      const blocked = await invokeCall({ toolName: "read", toolCallId: "c", input: { path: "/x:wrap" } });
      expect(blocked!.block).toBe(true);
      const changed = await handlers.tool_result(event as never, ctx as never);
      expect(changed!.additionalContext).toContain("allowAgentMode=false");
      expect(changed!.additionalContext).not.toContain(":wrap or :truncate");
      const disabledPrompt = await handlers.before_agent_start({ systemPrompt: "base" } as never);
      expect(JSON.stringify(disabledPrompt)).not.toContain(":wrap or :truncate");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  test("notifies the agent after settings change, once per tool", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const path = join(dir, "settings.json");
      const settings = { maxLines: 10, maxPreviewChars: 2000, mode: "head", longLines: "wrap", lineWidth: 80, before: 0, after: 0 };
      await writeFile(path, JSON.stringify(settings));
      const handlers: Record<string, (event: Result, ctx: Context) => Promise<{ additionalContext?: string } | undefined>> = {};
      toolOutputLines({ on: ((name: string, handler: (event: Result, ctx: Context) => Promise<{ additionalContext?: string } | undefined>) => { handlers[name] = handler; }) as never }, path);
      const ctx = { sessionManager: { saveArtifact: async () => "1" } };
      const event = { toolName: "read", content: [{ type: "text", text: "short" }] };
      const first = await handlers.tool_result(event, ctx);
      expect(first.additionalContext).toContain("maxLines=10, maxPreviewChars=2000, mode=head, longLines=wrap, lineWidth=80, before=0, after=0");
      expect(await handlers.tool_result(event, ctx)).toBeUndefined();
      await writeFile(path, JSON.stringify({ ...settings, maxLines: 20, maxPreviewChars: 3000, mode: "stride", longLines: "truncate", lineWidth: 120, before: 1, after: 2 }));
      const changed = await handlers.tool_result(event, ctx);
      expect(changed.additionalContext).toContain("maxLines=20, maxPreviewChars=3000, mode=stride, longLines=truncate, lineWidth=120, before=1, after=2");
      expect(await handlers.tool_result(event, ctx)).toBeUndefined();
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
  });

const widthLimits = { maxLines: 5, maxPreviewChars: 10000, mode: "head" as const, before: 0, after: 0, lineWidth: 40 };
const widthStore = { sessionManager: { saveArtifact: async () => "1" } };
const rows = (text: string, width: number) => text.split("\n").reduce((sum, line) => sum + Math.max(1, Math.ceil([...line].length / width)), 0);

describe("long-line modes", () => {
  test("wrap counts a long line against the visual budget and preserves the artifact", async () => {
    const text = "x".repeat(1000);
    let saved = "";
    const output = await limitResult({ toolName: "bash", content: [{ type: "text", text }] }, { sessionManager: { saveArtifact: async value => { saved = value; return "1"; } } }, { ...widthLimits, longLines: "wrap" });
    expect(saved).toBe(text);
    expect(rows(output!.content[0].text!, 40)).toBeLessThanOrEqual(5);
    expect(output!.content[0].text).toContain("local://1.log");
  });
  test("truncate marks shortened lines and saves their full text", async () => {
    const text = `${"a".repeat(60)}\nshort`;
    let saved = "";
    const output = await limitResult({ toolName: "bash", content: [{ type: "text", text }] }, { sessionManager: { saveArtifact: async value => { saved = value; return "1"; } } }, { ...widthLimits, longLines: "truncate" });
    expect(saved).toBe(text);
    expect(output!.content[0].text).toContain(`${"a".repeat(39)}…\nshort`);
    expect(rows(output!.content[0].text!, 40)).toBeLessThanOrEqual(5);
  });
  test("counts terminal cells for wide characters and tabs", async () => {
    const wide = "界".repeat(80);
    const output = await limitResult({ toolName: "bash", content: [{ type: "text", text: wide }] }, widthStore, { ...widthLimits, longLines: "truncate" });
    expect(Bun.stringWidth(output!.content[0].text!.split("\n")[0])).toBeLessThanOrEqual(40);
    const tabs = "\t".repeat(20);
    const tabOutput = await limitResult({ toolName: "bash", content: [{ type: "text", text: tabs }] }, widthStore, { ...widthLimits, longLines: "truncate" });
    expect(tabOutput!.content[0].text!.split("\n")[0]).toBe(`${"\t".repeat(13)}…`);
  });
  test("preserve retains the existing behavior", async () => {
    const text = "x".repeat(1000);
    expect(await limitResult({ toolName: "bash", content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "preserve" })).toBeUndefined();
  });
  test("explicit range returns full long line when it fits visual budget in truncate mode", async () => {
    const text = "x".repeat(120);
    const output = await limitResult({ toolName: "read", input: { path: "/tmp/file:1-1:raw" }, content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "truncate" });
    expect(output).toBeUndefined();
  });
  test("a raw single-line selector recovers a long line", async () => {
    const text = "x".repeat(120);
    expect(await limitResult({ toolName: "read", input: { path: "/tmp/file:1:raw" }, content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "truncate" })).toBeUndefined();
  });
  test("raw explicit range remains readable when allowAgentMode is enabled", async () => {
    const text = "x".repeat(120);
    for (const path of ["local://1.log:raw:1-1", "local://1.log:1-1:raw"]) {
      const event = { toolName: "read", input: { path }, content: [{ type: "text", text }] };
      expect(await limitResult(event, widthStore, { ...widthLimits, longLines: "truncate", allowAgentMode: true })).toBeUndefined();
      const output = await limitResult(event, widthStore, { ...widthLimits, longLines: "truncate", allowAgentMode: true }, true);
      expect(output!.content[0].text).toContain(`${"x".repeat(39)}…`);
    }
  });
  test("raw explicit range cannot bypass visual budgets", async () => {
    const text = "x".repeat(1000);
    const output = await limitResult({ toolName: "read", input: { path: "local://1.log:raw:1-1" }, content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "truncate", allowAgentMode: true });
    expect(rows(output!.content[0].text!, 40)).toBeLessThanOrEqual(5);
    expect(output!.content[0].text).toContain("local://1.log");
  });
  test("explicit range stays truncated when allowAgentMode is enabled", async () => {
    const text = Array.from({ length: 4 }, (_, i) => `${i + 1}|${"x".repeat(120)}`).join("\n");
    const output = await limitResult({ toolName: "read", input: { path: "/tmp/file:1-4" }, content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "truncate", allowAgentMode: true });
    const preview = output!.content[0].text!;
    expect(preview).toContain(`1|${"x".repeat(37)}…`);
    expect(preview).toContain(`4|${"x".repeat(37)}…`);
    expect(rows(preview, 40)).toBeLessThanOrEqual(5);
  });
  test("wrap notice reports how many lines were actually displayed", async () => {
    const text = Array.from({ length: 10 }, (_, i) => `${i + 1}|${"w".repeat(150)}`).join("\n");
    const output = await limitResult({ toolName: "read", input: { path: "/tmp/file:1-10" }, content: [{ type: "text", text }] }, widthStore, { maxLines: 6, maxPreviewChars: 10000, mode: "head", before: 0, after: 0, longLines: "wrap", lineWidth: 100 });
    const preview = output!.content[0].text!;
    expect(preview).toContain("[showed 3/10 lines · full output: local://1.log]");
    expect(rows(preview, 100)).toBeLessThanOrEqual(6);
  });
  test("an open-ended line selector retains per-line truncation", async () => {
    const text = "x".repeat(120);
    const output = await limitResult({ toolName: "read", input: { path: "/tmp/file:1" }, content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "truncate" });
    expect(output!.content[0].text).toContain(`${"x".repeat(39)}…`);
  });
  test("explicit range cuts oversized lines by total visual budget, not per-line width", async () => {
    const text = "x".repeat(1000);
    const output = await limitResult({ toolName: "read", input: { path: "/tmp/file:1-1:raw" }, content: [{ type: "text", text }] }, widthStore, { ...widthLimits, longLines: "truncate" });
    const preview = output!.content[0].text!;
    expect(preview.split("\n")[0].length).toBeGreaterThan(40);
    expect(rows(preview, 40)).toBeLessThanOrEqual(5);
    expect(preview).toContain("local://1.log");
  });
  test("explicit read ranges cannot bypass visual limits", async () => {
    const text = `1|${"x".repeat(1000)}`;
    const output = await limitResult({ toolName: "read", input: { path: "/tmp/file:1-1" }, content: [{ type: "text", text }], details: { displayContent: { text } } }, widthStore, { ...widthLimits, longLines: "wrap" });
    expect(rows(output!.content[0].text!, 40)).toBeLessThanOrEqual(5);
    expect((output!.details!.displayContent as { text: string }).text).toBe(output!.content[0].text);
  });
  test("structured task, eval and grep previews obey the visual budget", async () => {
    const text = "z".repeat(1000);
    for (const toolName of ["task", "eval", "grep"]) {
      const details = toolName === "task" ? { results: [{ output: text }] } : toolName === "eval" ? { cells: [{ output: text, views: [] }] } : { displayContent: text };
      const output = await limitResult({ toolName, content: [{ type: "text", text }], details }, widthStore, { ...widthLimits, longLines: "wrap" });
      const rendered = toolName === "task" ? (output!.details!.results as { output: string }[])[0].output : toolName === "eval" ? (output!.details!.cells as { output: string }[])[0].output : output!.details!.displayContent as string;
      expect(rows(rendered, 40)).toBeLessThanOrEqual(5);
    }
  });
});

const result = (text: string) => ({ toolName: "bash", content: [{ type: "text", text }] });

describe("tool output line limit", () => {
  test("slash command parses status, off, on and a line count", () => {
    const base = { off: false };
    expect(parseCommand("off", base).next).toEqual({ off: true });
    expect(parseCommand("25", base).next).toEqual({ off: false, maxLines: 25 });
    expect(parseCommand("on", { off: true }).next).toEqual({ off: false });
    expect(parseCommand("1", base).next).toBe(base);
    expect(parseCommand("", { off: true }).message).toContain("off");
  });

  test("stride mode keeps first and last lines, original numbers, and says it is sampled", async () => {
    const numbered = Array.from({ length: 100 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n");
    const out = await limitResult(result(numbered), { sessionManager: { saveArtifact: async () => "7" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const text = (out?.content[0] as { text: string }).text.split("\n");
    expect(text).toHaveLength(10);
    expect(text[0]).toBe("1|row 1");
    expect(text[8]).toBe("100|row 100");
    expect(text[9]).toContain("sampled 9/100");
    expect(text[9]).toContain("local://7.log");
  });

  test("stride mode numbers lines that arrive without numbers", async () => {
    const plain = Array.from({ length: 40 }, (_, i) => `log ${i + 1}`).join("\n");
    const out = await limitResult(result(plain), { sessionManager: { saveArtifact: async () => "2" } }, { maxLines: 5, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const text = (out?.content[0] as { text: string }).text.split("\n");
    expect(text.slice(0, 4)).toEqual(["1| log 1", "14| log 14", "27| log 27", "40| log 40"]);
  });

  test("stride context: before/after lines surround each point and the limit still holds", async () => {
    const numbered = Array.from({ length: 100 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n");
    const store = { sessionManager: { saveArtifact: async () => "7" } };
    const out = await limitResult(result(numbered), store, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 1, after: 1 });
    const text = (out?.content[0] as { text: string }).text.split("\n");
    expect(text.length).toBeLessThanOrEqual(10);
    expect(text[0]).toBe("1|row 1");
    expect(text[1]).toBe("2|row 2");
    expect(text[text.length - 2]).toBe("100|row 100");
    expect(text[text.length - 3]).toBe("99|row 99");
    const huge = await limitResult(result(numbered), store, { maxLines: 4, maxPreviewChars: 2000, mode: "stride", before: 5, after: 5 });
    expect((huge?.content[0] as { text: string }).text.split("\n").length).toBeLessThanOrEqual(4);
    const thirty = await limitResult(result(numbered), store, { maxLines: 30, maxPreviewChars: 4000, mode: "stride", before: 1, after: 1 });
    expect((thirty?.content[0] as { text: string }).text.split("\n").at(-1)).toBe("[sampled 28/100 lines · local://7.log]");
  });

  test("read artifact is saved without N| prefixes so reading it back does not double them", async () => {
    let saved = "";
    const text = Array.from({ length: 40 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n");
    const ctx = { sessionManager: { saveArtifact: async (value: string) => { saved = value; return "5"; } } };
    await limitResult({ toolName: "read", input: { path: "/x" }, content: [{ type: "text", text }], details: {} }, ctx, { maxLines: 10, maxPreviewChars: 2000, mode: "head", before: 0, after: 0 });
    expect(saved.split("\n")[0]).toBe("row 1");
    expect(saved.split("\n")).toHaveLength(40);
  });

  test("stride preserves skill provenance and does not add duplicate source numbers", async () => {
    const text = `[Skill file: /skills/example/SKILL.md]\n${Array.from({ length: 40 }, (_, i) => `${i + 1}|body ${i + 1}`).join("\n")}`;
    const out = await limitResult({ toolName: "read", input: { path: "skill://example" }, content: [{ type: "text", text }] }, { sessionManager: { saveArtifact: async () => "5" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text.split("\n")[0]).toBe("[Skill file: /skills/example/SKILL.md]");
    expect(block.text).toContain("5|body 5");
    expect(block.text).not.toMatch(/\d+\|\s*\d+\|/);
  });

  test("a short explicit range cannot bypass the character budget", async () => {
    const text = Array.from({ length: 3 }, (_, i) => `${i + 32}|${"x".repeat(100)}`).join("\n");
    let saved = "";
    const out = await limitResult({ toolName: "read", input: { path: "/x:32-34" }, content: [{ type: "text", text }], details: { displayContent: { text, startLine: 32 } } }, { sessionManager: { saveArtifact: async value => { saved = value; return "5"; } } }, { maxLines: 10, maxPreviewChars: 80, mode: "stride", before: 0, after: 0 });
    expect(saved).toContain("x".repeat(100));
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text).toContain("local://5.log");
    expect(block.text).not.toContain("sampled");
    expect(block.text.length).toBeLessThan(text.length);
  });

  test("skill provenance does not prevent removing generated read prefixes from artifacts", async () => {
    const text = "[Skill file: /tmp/SKILL.md]\n1|---\n2|name: example\n3|---";
    let saved = "";
    await limitResult({ toolName: "read", content: [{ type: "text", text }] }, { sessionManager: { saveArtifact: async value => { saved = value; return "5"; } } }, { maxLines: 2, maxPreviewChars: 2000, mode: "head", before: 0, after: 0 });
    expect(saved).toBe("[Skill file: /tmp/SKILL.md]\n---\nname: example\n---");
  });

  test("raw read content beginning with a number and pipe remains unchanged", async () => {
    const text = "1|payload\n2|payload\n3|payload";
    let saved = "";
    await limitResult({ toolName: "read", input: { path: "/tmp/data:raw" }, content: [{ type: "text", text }] }, { sessionManager: { saveArtifact: async value => { saved = value; return "5"; } } }, { maxLines: 2, maxPreviewChars: 2000, mode: "head", before: 0, after: 0 });
    expect(saved).toBe(text);
  });

  test("short read displays the exact model text with a one-based row gutter", async () => {
    const text = "alpha\nbeta";
    const out = await limitResult({ toolName: "read", input: { path: "/x:220-221:raw" }, content: [{ type: "text", text }], details: { displayContent: { text, startLine: 220, lineNumbers: [220, 221] }, contentType: "text/plain" } }, { sessionManager: { saveArtifact: async () => "5" } });
    expect(out!.content).toEqual([{ type: "text", text }]);
    expect(out!.details!.displayContent).toEqual({ text, startLine: 1 });
  });

  test("oversized raw reads are limited and their artifact remains verbatim", async () => {
    const text = Array.from({ length: 51 }, (_, i) => `row ${i + 220}\r`).join("\n");
    let saved = "";
    const out = await limitResult({ toolName: "read", input: { path: "/x:220-270:raw" }, content: [{ type: "text", text }], details: { displayContent: { text, startLine: 220 } } }, { sessionManager: { saveArtifact: async value => { saved = value; return "5"; } } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    expect(saved).toBe(text);
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text.split("\n").length).toBeLessThanOrEqual(10);
    expect(block.text).toContain("220| row 220");
    expect(block.text).toContain("270| row 270");
  });

  test("raw selector order does not change source numbering", async () => {
    const text = Array.from({ length: 51 }, (_, i) => `row ${i + 220}`).join("\n");
    for (const path of ["/x:220-270:raw", "/x:raw:220-270"]) {
      const out = await limitResult({ toolName: "read", input: { path }, content: [{ type: "text", text }], details: { displayContent: { text, startLine: 220 } } }, { sessionManager: { saveArtifact: async () => "5" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
      const block = out!.content[0];
      if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
      expect(block.text.split("\n")[0]).toBe("220| row 220");
      expect(block.text.split("\n").at(-2)).toBe("270| row 270");
      expect(out!.details!.displayContent).toEqual({ text: block.text, startLine: 1 });
    }
  });

  test("in-limit range with added context keeps model text and uses row gutter", async () => {
    const text = Array.from({ length: 14 }, (_, i) => `${i + 39}|row ${i + 39}`).join("\n");
    const out = await limitResult({ toolName: "read", input: { path: "/x:40-49" }, content: [{ type: "text", text }], details: { displayContent: { text, startLine: 39, lineNumbers: [39] } } }, { sessionManager: { saveArtifact: async () => "5" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    expect(out!.content).toEqual([{ type: "text", text }]);
    expect(out!.details!.displayContent).toEqual({ text, startLine: 1 });
  });

  test("sampled raw source lines keep numeric pipe content", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `${i + 1}|payload`).join("\n");
    const out = await limitResult({ toolName: "read", input: { path: "/x:220-259:raw" }, content: [{ type: "text", text }] }, { sessionManager: { saveArtifact: async () => "5" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text.split("\n")[0]).toBe("220| 1|payload");
    expect(block.text.split("\n").at(-2)).toBe("259| 40|payload");
  });

  test("read stride notice is short; coordinate guidance lives in the session note", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `${i + 101}|row ${i + 101}`).join("\n");
    const out = await limitResult({ toolName: "read", input: { path: "/x:101-140" }, content: [{ type: "text", text }], details: {} }, { sessionManager: { saveArtifact: async () => "5" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const notice = out!.content[0].text!.split("\n").at(-1)!;
    expect(notice).toBe("[sampled 9/40 lines · local://5.log]");
  });

  test("terminal preview of read shows exactly the text the model receives, line numbers included", async () => {
    const text = Array.from({ length: 100 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n");
    const plain = Array.from({ length: 100 }, (_, i) => `row ${i + 1}`).join("\n");
    const ctx = { sessionManager: { saveArtifact: async () => "5" } };
    for (const mode of ["stride", "head"] as const) {
      const out = await limitResult({ toolName: "read", content: [{ type: "text", text }], details: { displayContent: { text: plain, startLine: 1, lineNumbers: Array.from({ length: 100 }, (_, i) => i + 1) } } }, ctx, { maxLines: 10, maxPreviewChars: 2000, mode, before: 0, after: 0 });
      const display = out!.details!.displayContent as { text: string; lineNumbers?: unknown };
      expect(display.text).toBe((out!.content[0] as { text: string }).text);
      expect(display.text.split("\n")[0]).toBe("1|row 1");
      expect(display.lineNumbers).toBeUndefined();
      expect(out!.details!.contentType).toBe("text/plain");
    }
  });

  test("an OMP-elided read has one notice pointing to the full artifact", async () => {
    const text = `${Array.from({ length: 100 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n")}\n[Showing lines 1-100 and 168-251 of 251; 67 middle lines (3.2KB) elided. Read artifact://68 for full output]`;
    let saves = 0;
    const out = await limitResult({ toolName: "read", content: [{ type: "text", text }], details: { displayContent: { text: "old", startLine: 1 }, meta: { truncation: { artifactId: "68" }, other: "keep" } } }, { sessionManager: { saveArtifact: async () => { saves++; return "5"; } } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    const result = block.text;
    expect(result).toContain("[sampled ");
    expect(result).toContain("OMP omitted 67 of 251 source lines");
    expect(result).toContain("full output: local://68.log");
    expect(result).not.toContain("local://5.log");
    expect(result).not.toContain("[Showing lines");
    const display = out!.details!.displayContent;
    if (!display || typeof display !== "object" || !("text" in display)) throw new Error("missing display");
    expect(display.text).toBe(result);
    const meta = out!.details!.meta;
    if (!meta || typeof meta !== "object") throw new Error("missing metadata");
    expect("truncation" in meta).toBe(false);
    expect("other" in meta && meta.other).toBe("keep");
    expect(saves).toBe(0);
  });

  test("combines an OMP continuation notice with the sampled-result notice", async () => {
    const text = `${Array.from({ length: 70 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n")}\n\n[Showing lines 1-70 of 129 (9.6KB limit). Use :71 to continue]`;
    const out = await limitResult({ toolName: "read", input: { path: "notes.md" }, content: [{ type: "text", text }], details: { displayContent: { text: "old" }, meta: { truncation: { direction: "head", truncatedBy: "bytes", totalLines: 129, shownRange: { start: 1, end: 70 }, nextOffset: 71 }, other: "keep" } } }, { sessionManager: { saveArtifact: async () => "5" } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text).toContain("sampled");
    expect(block.text).toContain("OMP showed 1-70 of 129 source lines");
    expect(block.text).toContain("continue source at :71");
    expect(block.text).toContain("partial result: local://5.log");
    expect(block.text).not.toContain("[Showing lines");
    const meta = out!.details!.meta;
    if (!meta || typeof meta !== "object") throw new Error("missing metadata");
    expect("truncation" in meta).toBe(false);
    expect("other" in meta && meta.other).toBe("keep");
  });

  test("does not trust a continuation footer without matching metadata", async () => {
    const text = `${Array.from({ length: 70 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n")}\n\n[Showing lines 1-70 of 129 (9.6KB limit). Use :71 to continue]`;
    let saved = "";
    const out = await limitResult({ toolName: "read", input: { path: "notes.md" }, content: [{ type: "text", text }], details: {} }, { sessionManager: { saveArtifact: async value => { saved = value; return "5"; } } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text).not.toContain("OMP showed 1-70 of 129 source lines");
    expect(saved).toContain("[Showing lines 1-70 of 129");
  });

  test("a footer without matching native truncation metadata is not trusted", async () => {
    const text = `${Array.from({ length: 100 }, (_, i) => `${i + 1}|row ${i + 1}`).join("\n")}\n[Showing lines 1-100 and 168-251 of 251; 67 middle lines (3.2KB) elided. Read artifact://68 for full output]`;
    let saved = "";
    const out = await limitResult({ toolName: "read", content: [{ type: "text", text }], details: {} }, { sessionManager: { saveArtifact: async value => { saved = value; return "5"; } } }, { maxLines: 10, maxPreviewChars: 2000, mode: "stride", before: 0, after: 0 });
    const block = out!.content[0];
    if (!("text" in block) || typeof block.text !== "string") throw new Error("missing text");
    expect(block.text).toContain("local://5.log");
    expect(saved).toContain("Read artifact://68 for full output");
  });

  test("a range read within the limit returns in full even when OMP adds context lines", async () => {
    const text = Array.from({ length: 14 }, (_, i) => `${i + 39}|row ${i + 39}`).join("\n");
    const ctx = { sessionManager: { saveArtifact: async () => "5" } };
    const limits = { maxLines: 10, maxPreviewChars: 2000, mode: "stride" as const, before: 0, after: 0 };
    expect(await limitResult({ toolName: "read", input: { path: "/x/a.ts:40-49" }, content: [{ type: "text", text }], details: {} }, ctx, limits)).toBeUndefined();
    expect(await limitResult({ toolName: "read", input: { path: "/x/a.ts:40-50" }, content: [{ type: "text", text }], details: {} }, ctx, limits)).toBeUndefined();
    expect(await limitResult({ toolName: "read", input: { path: "/x/a.ts:raw:40-49" }, content: [{ type: "text", text }], details: {} }, ctx, limits)).toBeUndefined();
    expect(await limitResult({ toolName: "read", input: { path: "/x/a.ts:40+10" }, content: [{ type: "text", text }], details: {} }, ctx, limits)).toBeUndefined();
    expect(await limitResult({ toolName: "read", input: { path: "/x/a.ts:40-60" }, content: [{ type: "text", text }], details: {} }, ctx, limits)).toBeDefined();
  });


  test("slash command accepts context tokens together with mode", () => {
    expect(parseCommand("stride context=2", { off: false }).next).toEqual({ off: false, mode: "stride", before: 2, after: 2 });
    expect(parseCommand("before=1 after=3", { off: false }).next).toEqual({ off: false, before: 1, after: 3 });
    const base = { off: false };
    expect(parseCommand("after=x", base).next).toBe(base);
  });

  test("/tool-lines stride adds a system-prompt note; head removes it", async () => {
    const promptHooks: Array<(event: { systemPrompt?: unknown }) => Promise<unknown>> = [];
    let command: (args: string, ctx: { ui: { notify(message: string): void } }) => Promise<void> = async () => {};
    toolOutputLines({
      on: ((name: string, h: (...args: never[]) => Promise<unknown>) => { if (name === "before_agent_start") promptHooks.push(h as never); }) as never,
      registerCommand: (_n, def) => { command = def.handler; },
    });
    const ui = { ui: { notify() {} } };
    await command("stride", ui);
    expect(JSON.stringify(await promptHooks[0]({ systemPrompt: "base" }))).toContain("evenly spaced sample");
    const arrayStride = await promptHooks[0]({ systemPrompt: ["base", "second"] }) as { systemPrompt: string[] };
    expect(Array.isArray(arrayStride.systemPrompt)).toBe(true);
    expect(arrayStride.systemPrompt).toHaveLength(3);
    expect(arrayStride.systemPrompt[2]).toContain("evenly spaced sample");
    await command("head", ui);
    const headPrompt = await promptHooks[0]({ systemPrompt: ["base"] }) as { systemPrompt: string[] };
    expect(headPrompt.systemPrompt[1]).toContain("read <path>:START-END");
    expect(headPrompt.systemPrompt[1]).not.toContain("evenly spaced sample");
  });

  test("/tool-lines off stops truncation for the session", async () => {
    const handlers: Record<string, (event: Result, ctx: Context) => Promise<unknown>> = {};
    const promptHooks: Array<(event: { systemPrompt?: unknown }) => Promise<unknown>> = [];
    let command: (args: string, ctx: { ui: { notify(message: string, level?: string): void } }) => Promise<void> = async () => {};
    toolOutputLines({
      on: ((name: string, h: (...args: never[]) => Promise<unknown>) => { if (name === "tool_result") handlers[name] = h as never; else promptHooks.push(h as never); }) as never,
      registerCommand: (_n, def) => { command = def.handler; },
    });
    const ctx = { sessionManager: { saveArtifact: async () => "1" }, ui: { notify() {} } } satisfies Context & { ui: { notify(): void } };
    const long = Array.from({ length: 50 }, (_, i) => `l${i}`).join("\n");
    expect(await handlers.tool_result(result(long), ctx)).toBeDefined();
    await command("off", ctx);
    expect(await handlers.tool_result(result(long), ctx)).toEqual({ additionalContext: "tool-output-lines settings for bash: off." });
    await command("on", ctx);
    expect(await handlers.tool_result(result(long), ctx)).toBeDefined();
  });

  test("loads user limits and applies them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, JSON.stringify({ maxLines: 3, maxPreviewChars: 30 }));
      const limits = await loadLimits(path);
      const output = await limitResult(result("one\ntwo\nthree\nfour"), { sessionManager: { saveArtifact: async () => "1" } }, limits);
      expect(output!.content[0].text!.split("\n")).toHaveLength(3);
      expect(limits).toEqual({ maxLines: 3, maxPreviewChars: 30, mode: "head", before: 0, after: 0 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("inherits and overrides long-line configuration", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, JSON.stringify({ maxLines: 10, maxPreviewChars: 2000, longLines: "wrap", lineWidth: 80, tools: { grep: { longLines: "truncate", lineWidth: 120 } } }));
      expect(await loadLimits(path, "read")).toMatchObject({ longLines: "wrap", lineWidth: 80 });
      expect(await loadLimits(path, "grep")).toMatchObject({ longLines: "truncate", lineWidth: 120 });
      await writeFile(path, JSON.stringify({ maxLines: 10, maxPreviewChars: 2000, longLines: "invalid" }));
      expect(await loadLimits(path)).not.toHaveProperty("longLines");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("applies per-tool overrides and inherits global values", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const path = join(dir, "config.json");
      await writeFile(path, JSON.stringify({ maxLines: 10, maxPreviewChars: 2000, tools: { bash: { maxLines: 3 }, grep: { maxPreviewChars: 300 } } }));
      expect(await loadLimits(path, "bash")).toEqual({ maxLines: 3, maxPreviewChars: 2000, mode: "head", before: 0, after: 0 });
      expect(await loadLimits(path, "grep")).toEqual({ maxLines: 10, maxPreviewChars: 300, mode: "head", before: 0, after: 0 });
      expect(await loadLimits(path, "read")).toEqual({ maxLines: 10, maxPreviewChars: 2000, mode: "head", before: 0, after: 0 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("respects XDG_CONFIG_HOME when selecting the config file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const configDir = join(dir, "omp");
      await mkdir(configDir);
      await writeFile(join(configDir, "tool-output-lines.json"), JSON.stringify({ maxLines: 3, maxPreviewChars: 100 }));
      const child = spawnSync(process.execPath, ["-e", 'import { loadLimits } from "./packages/tool-output-lines/limit.ts"; console.log(JSON.stringify(await loadLimits()))'], { cwd: process.cwd(), env: { ...process.env, XDG_CONFIG_HOME: dir }, encoding: "utf8" });
      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ maxLines: 3, maxPreviewChars: 100, mode: "head", before: 0, after: 0 });
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("caps read and grep display metadata as well as model output", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const ctx = { sessionManager: { saveArtifact: async () => "7" } };
    const limits = { maxLines: 10, maxPreviewChars: 2000, mode: "head" as const, before: 0, after: 0 };
    const read = await limitResult({ toolName: "read", input: { path: "local://4.log" }, content: [{ type: "text", text }], details: { resolvedPath: "/long/path", displayContent: { text, startLine: 1, lineNumbers: Array.from({ length: 40 }, (_, i) => i + 1) } } }, ctx, limits);
    const display = read!.details!.displayContent as { text: string };
    expect(display.text.split("\n")).toHaveLength(10);
    expect(display.text).toContain("local://7.log");
    expect(read!.details!.resolvedPath).toBeUndefined();
    const grep = await limitResult({ toolName: "grep", content: [{ type: "text", text }], details: { displayContent: text } }, ctx, limits);
    expect((grep!.details!.displayContent as string).split("\n")).toHaveLength(10);
  });

  test("caps eval cell output in the terminal", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const output = await limitResult({ toolName: "eval", content: [{ type: "text", text }], details: { cells: [{ code: "print()", output: text, views: [{ text, view: { kind: "markdown", text } }] }] } }, { sessionManager: { saveArtifact: async () => "9" } }, { maxLines: 10, maxPreviewChars: 2000 });
    const cell = (output!.details!.cells as { output: string; views: unknown[] }[])[0];
    expect(cell.output.split("\n")).toHaveLength(10);
    expect(cell.output).toContain("local://9.log");
    expect(cell.views).toEqual([]);
  });

  test("caps AST, glob, and task output metadata", async () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n");
    const ctx = { sessionManager: { saveArtifact: async () => "8" } };
    const limits = { maxLines: 10, maxPreviewChars: 2000 };
    for (const toolName of ["ast_grep", "ast_edit"]) {
      const output = await limitResult({ toolName, content: [{ type: "text", text }], details: { displayContent: text } }, ctx, limits);
      expect((output!.details!.displayContent as string).split("\n")).toHaveLength(10);
    }
    const glob = await limitResult({ toolName: "glob", content: [{ type: "text", text }], details: { files: Array.from({ length: 40 }, (_, i) => `file${i}`) } }, ctx, limits);
    expect(glob!.details!.files).toBeUndefined();
    expect(glob!.details!.fileCount).toBeUndefined();
    expect(glob!.details!.truncated).toBe(true);
    const task = await limitResult({ toolName: "task", content: [{ type: "text", text }], details: { results: [{ output: text }, { output: text }] } }, ctx, limits);
    const results = task!.details!.results as { output: string }[];
    expect(results[0].output.split("\n")).toHaveLength(10);
    expect(results[1].output).toBe("");
  });

  test("keeps short results unchanged", async () => {
    expect(await limitResult(result("one\ntwo"), { sessionManager: { saveArtifact: async () => "1" } })).toBeUndefined();
  });

  test("saves complete output and emits at most ten lines", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const text = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join("\n");
      const image = { type: "image", data: "abc" };
      let saved = "";
      const output = await limitResult({ ...result(text), content: [...result(text).content, image] }, { sessionManager: { saveArtifact: async value => { saved = value; return "7"; } } });
      expect(output).toBeDefined();
      const preview = output!.content[0].text!;
      expect(preview.split("\n")).toHaveLength(10);
      expect(preview).toContain("[25 lines · full output: local://7.log]");
      expect(saved).toBe(text);
      expect(output!.content[1]).toEqual(image);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("bounds a single oversized line", async () => {
    const dir = await mkdtemp(join(tmpdir(), "output-limit-"));
    try {
      const output = await limitResult(result("x".repeat(5000)), { sessionManager: { saveArtifact: async () => "1" } });
      expect(output!.content[0].text!.length).toBeLessThan(2300);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  test("does not lose output if storage is unavailable", async () => {
    const text = Array(11).fill("line").join("\n");
    expect(await limitResult(result(text), { sessionManager: { saveArtifact: async () => undefined } })).toBeUndefined();
    expect(await limitResult(result(text), { sessionManager: { saveArtifact: async () => { throw new Error("storage unavailable"); } } })).toBeUndefined();
  });
});
