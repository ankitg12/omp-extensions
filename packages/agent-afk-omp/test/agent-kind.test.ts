import { afterEach, expect, mock, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Subagents have no terminal input, so idle detection would auto-engage AFK and inject
// an AFK prompt into the subagent. Detection must arm only in kinds listed in `agents`.
const home = mkdtempSync(join(tmpdir(), "agent-afk-kind-"));
const configDir = join(home, ".omp", "agent");
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, "agent-afk.yml"), "{}\n");
mock.module("os", () => ({ homedir: () => home }));

// Dynamic imports are required so the os mock is installed before the modules load.
const { default: agentAfk } = await import("../agent-afk.ts");
const { loadConfig } = await import("../afk-state.ts");
const configPath = join(configDir, "agent-afk.yml");

type Handler = (event: unknown, ctx: unknown) => unknown;
const realSetInterval = globalThis.setInterval;
afterEach(() => {
	globalThis.setInterval = realSetInterval;
});

function load(): { handlers: Record<string, Handler[]>; armed: () => number; inputHooks: () => number; commands: Record<string, { handler: Handler }>; messages: string[] } {
	const handlers: Record<string, Handler[]> = {};
	const commands: Record<string, { handler: Handler }> = {};
	const messages: string[] = [];
	const pi = {
		setLabel: () => undefined,
		on: (event: string, handler: Handler) => {
			handlers[event] = [...(handlers[event] ?? []), handler];
		},
		registerCommand: (name: string, command: { handler: Handler }) => { commands[name] = command; },
		sendUserMessage: (message: string) => { messages.push(message); },
		events: { emit: () => undefined, on: () => undefined },
	};
	agentAfk(pi as never);
	let count = 0;
	globalThis.setInterval = (() => {
		count++;
		return realSetInterval(() => undefined, 1_000_000);
	}) as unknown as typeof setInterval;
	let hooks = 0;
	handlers.__ui = [
		() => ({
			onTerminalInput: () => {
				hooks++;
				return () => undefined;
			},
		}),
	];
	return { handlers, armed: () => count, inputHooks: () => hooks, commands, messages };
}

function ctx(kind: "main" | "sub", handlers: Record<string, Handler[]>): unknown {
	return { agent: { kind, depth: kind === "main" ? 0 : 1 }, hasUI: kind === "main", ui: handlers.__ui?.[0]?.({}, {}) };
}

test("loads YAML options and fills omitted defaults", () => {
	writeFileSync(configPath, "debounceMs: 900000\nagents: [main, sub]\n");
	try {
		expect(loadConfig()).toEqual({ debounceMs: 900000, checkIntervalMs: 15000, debug: false, agents: ["main", "sub"] });
	} finally {
		writeFileSync(configPath, "{}\n");
	}
});

test("fails for missing YAML even if JSON exists", () => {
	rmSync(configPath);
	writeFileSync(join(configDir, "agent-afk.json"), "{}");
	try {
		expect(() => loadConfig()).toThrow("failed to load");
	} finally {
		rmSync(join(configDir, "agent-afk.json"));
		writeFileSync(configPath, "{}\n");
	}
});

test("rejects malformed YAML and invalid settings", () => {
	try {
		for (const yaml of ["[", "[]", "debounceMs: 0", "checkIntervalMs: -1", "debug: nope", "agents: [1]", "unknown: true"]) {
			writeFileSync(configPath, yaml);
			expect(() => loadConfig()).toThrow();
		}
	} finally {
		writeFileSync(configPath, "{}\n");
	}
});
 test("AFK prompt uses the current goals command", async () => {
	const { commands, messages } = load();
	await commands.afk.handler("", {
		sessionManager: { getLeafId: () => "test-session" },
		ui: { setStatus: () => undefined, notify: () => undefined },
	});
	expect(messages).toHaveLength(1);
	expect(messages[0]).toContain("Run `goals`");
	expect(messages[0]).not.toContain("logseq-goals.py");
});

test("subagent session arms no AFK detection", async () => {
	const { handlers, armed, inputHooks } = load();
	await handlers.session_start?.[0]?.({}, ctx("sub", handlers));
	expect(armed()).toBe(0);
	expect(inputHooks()).toBe(0);
	await handlers.session_shutdown?.[0]?.({}, {});
});

test("main session arms AFK detection", async () => {
	const { handlers, armed, inputHooks } = load();
	await handlers.session_start?.[0]?.({}, ctx("main", handlers));
	expect(armed()).toBe(1);
	expect(inputHooks()).toBe(1);
	await handlers.session_shutdown?.[0]?.({}, {});
});
