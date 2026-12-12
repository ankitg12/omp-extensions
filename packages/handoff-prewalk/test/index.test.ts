import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, test, vi } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import handoffPrewalk from "../src/index";

const planner = { provider: "anthropic", id: "planner" } as unknown as Model;
const target = { provider: "openai", id: "worker" } as unknown as Model;
const previousLogPath = process.env.OMP_HANDOFF_PREWALK_LOG;
const testLogDir = mkdtempSync(join(tmpdir(), "handoff-prewalk-test-"));
const testLogPath = join(testLogDir, "handoff-prewalk.log");
process.env.OMP_HANDOFF_PREWALK_LOG = testLogPath;

afterAll(() => {
 if (previousLogPath === undefined) delete process.env.OMP_HANDOFF_PREWALK_LOG;
 else process.env.OMP_HANDOFF_PREWALK_LOG = previousLogPath;
 rmSync(testLogDir, { recursive: true, force: true });
});


type Handler = (event: unknown, ctx: ExtensionContext) => Promise<void> | void;

describe("handoff-prewalk extension", () => {
 let handlers: Record<string, Handler> = {};
 let setModel = vi.fn(async (_model: Model) => true);
 let notify = vi.fn((_message: string, _level?: string) => undefined);
 let setStatus = vi.fn((_key: string, _text: string | undefined) => undefined);
 let resolveModel = (role: string): Model | undefined =>
  role === "@slow" ? planner : role === "@smol" ? target : undefined;
 let ctx = createContext();

 function createContext(): ExtensionContext {
  return {
   models: { resolve: (role: string) => resolveModel(role) },
   ui: { notify, setStatus },
  } as unknown as ExtensionContext;
 }

 beforeEach(() => {
  handlers = {};
  setModel = vi.fn(async (_model: Model) => true);
  notify = vi.fn((_message: string, _level?: string) => undefined);
  setStatus = vi.fn((_key: string, _text: string | undefined) => undefined);
  resolveModel = (role: string) => (role === "@slow" ? planner : role === "@smol" ? target : undefined);
  ctx = createContext();

  const api = {
   setLabel: vi.fn(),
   setModel,
   on: (event: string, handler: Handler) => {
    handlers[event] = handler;
   },
  } as unknown as ExtensionAPI; // Minimal in-process test double for the public extension boundary.
  handoffPrewalk(api);
 });

 test("handoff restores slow planner then demotes once after the first successful edit/write", async () => {
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  expect(setModel).toHaveBeenCalledTimes(1);
  expect(setModel).toHaveBeenLastCalledWith(planner);

  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "read", isError: false }, ctx);
  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: true }, ctx);
  expect(setModel).toHaveBeenCalledTimes(1);

  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);
  expect(setModel).toHaveBeenCalledTimes(2);
  expect(setModel).toHaveBeenLastCalledWith(target);

  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "write", isError: false }, ctx);
  expect(setModel).toHaveBeenCalledTimes(2);
 });

 test("shows Pre-walk while armed and clears it after demotion", async () => {
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  expect(setStatus).toHaveBeenLastCalledWith("handoff-prewalk", "Pre-walk → @smol");

  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);
  expect(setStatus).toHaveBeenLastCalledWith("handoff-prewalk", undefined);
 });

 test("clears an armed Pre-walk status on another session switch", async () => {
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  await handlers.session_switch({ type: "session_switch", reason: "new" }, ctx);
  expect(setStatus).toHaveBeenLastCalledWith("handoff-prewalk", undefined);
 });

 test("handoff child resolves configured planner before returning to the fast target", async () => {
  const fast = { provider: "generic-fast-provider", id: "fast-model" } as unknown as Model;
  const planner = { provider: "generic-planner-provider", id: "planner-model" } as unknown as Model;
  let current = fast;
  resolveModel = (role: string) => (role === "@slow" ? planner : role === "@smol" ? fast : undefined);
  setModel.mockImplementation(async (model: Model) => {
   current = model;
   return true;
  });
  ctx = createContext();

  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  expect(current).toBe(planner);
  expect(setModel).toHaveBeenLastCalledWith(planner);

  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);
  expect(current).toBe(fast);
  expect(setModel).toHaveBeenLastCalledWith(fast);
 });

 test("non-handoff switches disarm without changing models", async () => {
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  await handlers.session_switch({ type: "session_switch", reason: "new" }, ctx);
  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);
  expect(setModel).toHaveBeenCalledTimes(1);
  expect(setModel).toHaveBeenLastCalledWith(planner);
 });

 test("unresolved roles leave the extension disarmed", async () => {
  resolveModel = () => undefined;
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);
  expect(setModel).not.toHaveBeenCalled();
  expect(notify).toHaveBeenCalledWith(expect.stringContaining("could not resolve"), "warning");
 });

 test("failed demotion retries on the next successful edit/write", async () => {
  setModel.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);
  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "write", isError: false }, ctx);
  expect(setModel).toHaveBeenCalledTimes(3);
  expect(setModel).toHaveBeenLastCalledWith(target);
 });

 test("writes durable lifecycle diagnostics", async () => {
  await handlers.session_switch({ type: "session_switch", reason: "handoff" }, ctx);
  await handlers.tool_execution_end({ type: "tool_execution_end", toolName: "edit", isError: false }, ctx);

  const contents = readFileSync(testLogPath, "utf8");
  expect(contents).toContain('"event":"loaded"');
  expect(contents).toContain('"event":"session_switch"');
  expect(contents).toContain('"event":"planner_switch_finished"');
  expect(contents).toContain('"event":"armed"');
  expect(contents).toContain('"event":"demotion_triggered"');
  expect(contents).toContain('"event":"demotion_finished"');
 });
});
