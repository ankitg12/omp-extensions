import { describe, expect, setSystemTime, test } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import governor, {
	branchCost,
	branchTurns,
	compileRules,
	isPruneOnly,
	configuredEffort,
	createEnvironment,
	decide,
	ENTRY_TYPE,
	AGGRESSIVE_EPOCH_SHAPE,
	stallStreak,
	loadConfig,
	prunableTokens,
	restoreState,
	type RuleVars,
	type ShiftState,
} from "./governor.ts";

describe("model-specific instructions", () => {
	test("validates exact selectors and resolves paths relative to config", () => {
		const dir = mkdtempSync(join(tmpdir(), "gov-model-config-"));
		try {
			const path = join(dir, "governor.yml");
			writeFileSync(path, 'rules: []\nmodelInstructions:\n  provider/model: guidance.md\n');
			expect(loadConfig(path)?.modelInstructions).toEqual({ "provider/model": join(dir, "guidance.md") });
			writeFileSync(path, 'rules: []\nmodelInstructions:\n  bad: guidance.md\n');
			expect(() => loadConfig(path)).toThrow(/invalid modelInstructions selector/);
			writeFileSync(path, 'rules: []\nmodelInstructions:\n  provider/model: 42\n');
			expect(() => loadConfig(path)).toThrow(/modelInstructions/);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("main session composes prompts, follows model switches, and warns on missing files", async () => {
		const dir = mkdtempSync(join(tmpdir(), "gov-model-hook-"));
		const oldConfig = process.env.OMP_GOVERNOR_CONFIG;
		const oldLog = process.env.OMP_GOVERNOR_LOG;
		try {
			const config = join(dir, "governor.yml");
			writeFileSync(join(dir, "one.md"), "ONE instruction");
			writeFileSync(join(dir, "two.md"), "TWO instruction");
			writeFileSync(config, 'rules: []\nmodelInstructions:\n  provider/one: one.md\n  provider/two: two.md\n  provider/missing: missing.md\n');
			process.env.OMP_GOVERNOR_CONFIG = config;
			process.env.OMP_GOVERNOR_LOG = join(dir, "log.jsonl");
			const handlers: Record<string, Function> = {};
			const pi = { on: (name: string, fn: Function) => { handlers[name] = fn; }, events: { on: () => {} }, registerCommand: () => {}, appendEntry: () => {} };
			governor(pi as never);
			const notices: string[] = [];
			const ctx = { agent: { kind: "main" }, model: { provider: "provider", id: "one" }, ui: { notify: (msg: string) => notices.push(msg) }, sessionManager: { getEntries: () => [] } };
			await handlers.session_start({}, ctx);
			const event = { reason: "prompt", systemPrompt: ["common safety", "output style"] };
			const first = handlers.before_agent_start(event, ctx);
			expect(first.systemPrompt).toEqual(["common safety", "output style", expect.stringContaining("ONE instruction")]);
			ctx.model.id = "two";
			const second = handlers.before_agent_start(event, ctx);
			expect(second.systemPrompt).toEqual(["common safety", "output style", expect.stringContaining("TWO instruction")]);
			expect(JSON.stringify(second)).not.toContain("ONE instruction");
			ctx.model.id = "unmapped";
			expect(handlers.before_agent_start(event, ctx)).toBeUndefined();
			ctx.model.id = "one";
			ctx.agent.kind = "sub";
			expect(handlers.before_agent_start(event, ctx)).toBeUndefined();
			ctx.agent.kind = "main";
			ctx.model.id = "missing";
			expect(handlers.before_agent_start(event, ctx)).toBeUndefined();
			expect(notices.some(n => n.includes("Model instructions unavailable"))).toBe(true);
		} finally {
			if (oldConfig === undefined) delete process.env.OMP_GOVERNOR_CONFIG; else process.env.OMP_GOVERNOR_CONFIG = oldConfig;
			if (oldLog === undefined) delete process.env.OMP_GOVERNOR_LOG; else process.env.OMP_GOVERNOR_LOG = oldLog;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("run suggestions", () => {
	test("validates suggestion configuration", () => {
		const dir = mkdtempSync(join(tmpdir(), "gov-suggestions-config-"));
		try {
			const path = join(dir, "governor.yml");
			writeFileSync(path, 'rules: []\nsuggestions:\n  - name: quiet\n    when: quiet_tool_calls >= 10\n    message: update please\n');
			expect(loadConfig(path)?.suggestions).toEqual([{ name: "quiet", when: "quiet_tool_calls >= 10", message: "update please" }]);
			writeFileSync(path, 'rules: []\nsuggestions:\n  - name: quiet\n    when: "true"\n    message: ""\n');
			expect(() => loadConfig(path)).toThrow(/must be a non-empty string/);
			writeFileSync(path, 'rules: []\nsuggestions:\n  - { name: quiet, when: "true", message: one }\n  - { name: quiet, when: "true", message: two }\n');
			expect(() => loadConfig(path)).toThrow(/duplicate nudge name/);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("injects once per quiet threshold, resets on text and respects run and agent scope", async () => {
		const dir = mkdtempSync(join(tmpdir(), "gov-suggestions-hook-"));
		const oldConfig = process.env.OMP_GOVERNOR_CONFIG;
		const oldLog = process.env.OMP_GOVERNOR_LOG;
		try {
			const config = join(dir, "governor.yml");
			writeFileSync(config, 'rules: []\nagents: [main]\nsuggestions:\n  - name: quiet\n    when: quiet_tool_calls >= 3 && model == "provider/one"\n    message: update please\n');
			process.env.OMP_GOVERNOR_CONFIG = config;
			process.env.OMP_GOVERNOR_LOG = join(dir, "log.jsonl");
			const handlers: Record<string, Function> = {};
			const pi = { on: (name: string, fn: Function) => { handlers[name] = fn; }, events: { on: () => {} }, registerCommand: () => {}, appendEntry: () => {} };
			governor(pi as never);
			const ctx = { agent: { kind: "main" }, model: { provider: "provider", id: "one" }, ui: { notify: () => {} }, sessionManager: { getEntries: () => [], getBranch: () => [] }, getContextUsage: () => undefined };
			await handlers.session_start({}, ctx);
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			handlers.agent_start({}, ctx);
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			handlers.assistant_message({ message: { content: [{ type: "thinking", thinking: "private" }] } }, ctx);
			expect(handlers.tool_result({}, ctx)).toEqual({ additionalContext: "update please" });
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			handlers.assistant_message({ message: { content: [{ type: "text", text: "working" }] } }, ctx);
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			expect(handlers.tool_result({}, ctx)).toEqual({ additionalContext: "update please" });
			await handlers.agent_end({}, ctx);
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			ctx.agent.kind = "sub";
			handlers.agent_start({}, ctx);
			for (let i = 0; i < 4; i++) expect(handlers.tool_result({}, ctx)).toBeUndefined();
		} finally {
			if (oldConfig === undefined) delete process.env.OMP_GOVERNOR_CONFIG; else process.env.OMP_GOVERNOR_CONFIG = oldConfig;
			if (oldLog === undefined) delete process.env.OMP_GOVERNOR_LOG; else process.env.OMP_GOVERNOR_LOG = oldLog;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

async function withCompactionGovernor(config: string, check: (fixture: {
	compact: (method?: string) => Promise<void>;
	start: () => void;
	end: () => Promise<void>;
	turn: () => Promise<void>;
	ctx: { agent: { kind: string } };
	current: () => string;
	lookups: string[];
	switches: string[];
	notices: string[];
	entries: unknown[];
}) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "gov-compaction-"));
	const oldConfig = process.env.OMP_GOVERNOR_CONFIG;
	const oldLog = process.env.OMP_GOVERNOR_LOG;
	try {
		const path = join(dir, "governor.yml");
		writeFileSync(path, config);
		process.env.OMP_GOVERNOR_CONFIG = path;
		process.env.OMP_GOVERNOR_LOG = join(dir, "log.jsonl");
		const handlers: Record<string, Function[]> = {};
		const lookups: string[] = [];
		const switches: string[] = [];
		const notices: string[] = [];
		const entries: unknown[] = [];
		let model = { provider: "provider", id: "original" };
		const ctx = {
			agent: { kind: "main" },
			get model() { return model; },
			models: {
				current: () => model,
				resolve(selector: string) {
					lookups.push(selector);
					if (selector === "missing") return undefined;
					return { provider: "provider", id: selector === "@default" ? "default" : selector.split("/").at(-1)! };
				},
			},
			getContextUsage: () => undefined,
			ui: { notify: (message: string) => notices.push(message) },
			sessionManager: { getEntries: () => entries },
		};
		governor({
			on: (name: string, fn: Function) => { (handlers[name] ??= []).push(fn); },
			events: { on: () => {} },
			registerCommand: () => {},
			appendEntry: (customType: string, data: unknown) => { entries.push({ type: "custom", customType, data }); },
			getThinkingLevel: () => "off",
			setModel: async (target: typeof model) => {
				if (target.id === "refused") return false;
				if (target.id === "error") throw new Error("selection failed");
				model = target;
				switches.push(target.id);
				return true;
			},
		} as never);
		for (const handler of handlers.session_start) await handler({}, ctx);
		let sequence = 0;
		await check({
			compact: async method => { await handlers.session_compact[0]({ compactionEntry: { id: `c${++sequence}`, method } }, ctx); },
			start: () => { for (const handler of handlers.agent_start) handler({}, ctx); },
			end: () => handlers.agent_end[0]({}, ctx),
			turn: () => handlers.turn_end[0]({}, ctx),
			ctx, current: () => model.id, lookups, switches, notices, entries,
		});
	} finally {
		if (oldConfig === undefined) delete process.env.OMP_GOVERNOR_CONFIG;
		else process.env.OMP_GOVERNOR_CONFIG = oldConfig;
		if (oldLog === undefined) delete process.env.OMP_GOVERNOR_LOG;
		else process.env.OMP_GOVERNOR_LOG = oldLog;
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("model after compaction", () => {
	test.each([undefined, "soft", "remote", "snapcompact", "handoff"])("committed %s compaction selects OMP default once", async method => {
		await withCompactionGovernor("afterCompaction: '@default'\n", async ({ compact, lookups, switches, entries }) => {
			await compact(method);
			await compact(method);
			expect(lookups).toEqual(["@default", "@default"]);
			expect(switches).toEqual(["default"]);
			expect(restoreState(entries).lastProgrammatic).toBe("provider/default");
		});
	});

	test("defers active compaction to the next turn boundary and wins over CEL model rules there", async () => {
		const config = "afterCompaction: provider/chosen\nrules:\n  - when: 'true'\n    use: provider/rule\n";
		await withCompactionGovernor(config, async ({ compact, start, turn, end, current, switches, entries }) => {
			start();
			await compact("soft");
			await compact("handoff");
			expect(current()).toBe("original");
			await turn();
			expect(switches).toEqual(["chosen"]);
			await end();
			expect(switches).toEqual(["chosen"]);
			expect(entries).toContainEqual(expect.objectContaining({ data: expect.objectContaining({ method: "handoff" }) }));
			start();
			await end();
			expect(switches).toEqual(["chosen", "rule"]);
		});
	});

	test("honors opt-in, governor enablement, and agent scope", async () => {
		await withCompactionGovernor("rules: []\n", async ({ compact, lookups }) => {
			await compact("soft");
			expect(lookups).toEqual([]);
		});
		await withCompactionGovernor("enabled: false\nafterCompaction: '@default'\n", async ({ compact, lookups }) => {
			await compact("soft");
			expect(lookups).toEqual([]);
		});
		await withCompactionGovernor("afterCompaction: '@default'\n", async ({ compact, ctx, lookups }) => {
			ctx.agent.kind = "sub";
			await compact("soft");
			expect(lookups).toEqual([]);
		});
	});

	test.each(["missing", "provider/refused", "provider/error"])("retains current model when %s cannot be selected", async selector => {
		await withCompactionGovernor(`afterCompaction: '${selector}'\n`, async ({ compact, current, notices, entries }) => {
			await compact("remote");
			expect(current()).toBe("original");
			expect(notices).toEqual([expect.stringContaining(selector)]);
			expect(entries).toEqual([]);
		});
	});
});

describe("nudge policy: turn-start and retro suggestions", () => {
	/** Load the extension against a temp config; returns handlers, emitted bus events and cleanup. */
	async function boot(yaml: string, branch: unknown[] = []) {
		const dir = mkdtempSync(join(tmpdir(), "gov-nudge-"));
		const oldConfig = process.env.OMP_GOVERNOR_CONFIG;
		const oldLog = process.env.OMP_GOVERNOR_LOG;
		const config = join(dir, "governor.yml");
		writeFileSync(config, yaml);
		process.env.OMP_GOVERNOR_CONFIG = config;
		process.env.OMP_GOVERNOR_LOG = join(dir, "log.jsonl");
		const handlers: Record<string, Function> = {};
		const busListeners: Record<string, Function[]> = {};
		const emitted: Array<{ channel: string; data: unknown }> = [];
		const pi = {
			on: (name: string, fn: Function) => { handlers[name] = fn; },
			events: {
				on: (channel: string, fn: Function) => { (busListeners[channel] ??= []).push(fn); },
				emit: (channel: string, data: unknown) => {
					emitted.push({ channel, data });
					for (const fn of busListeners[channel] ?? []) fn(data);
				},
			},
			registerCommand: () => {},
			appendEntry: () => {},
		};
		governor(pi as never);
		const ctx = { agent: { kind: "main" }, model: { provider: "provider", id: "one" }, ui: { notify: () => {} }, sessionManager: { getEntries: () => [], getBranch: () => branch }, getContextUsage: () => undefined };
		await handlers.session_start({}, ctx);
		const cleanup = () => {
			setSystemTime();
			if (oldConfig === undefined) delete process.env.OMP_GOVERNOR_CONFIG; else process.env.OMP_GOVERNOR_CONFIG = oldConfig;
			if (oldLog === undefined) delete process.env.OMP_GOVERNOR_LOG; else process.env.OMP_GOVERNOR_LOG = oldLog;
			rmSync(dir, { recursive: true, force: true });
		};
		return { handlers, ctx, emitted, emitBus: pi.events.emit, cleanup };
	}
	const user = (text: string) => ({ type: "message", message: { role: "user", content: text, timestamp: 1 } });

	test("validates separate suggestions (message/items) and retros blocks", () => {
		const dir = mkdtempSync(join(tmpdir(), "gov-nudge-config-"));
		try {
			const path = join(dir, "governor.yml");
			writeFileSync(
				path,
				'rules: []\nretros:\n  - { name: pulse, when: "true" }\n  - { name: mini-stuck, retro: mini, when: "true" }\nsuggestions:\n  - { name: a, when: "true", at: turn, message: hi }\n  - { name: pool, when: "true", items: [one, two], wrapWith: ">> {item}" }\n',
			);
			const loaded = loadConfig(path);
			expect(loaded?.retros).toEqual([
				{ name: "pulse", when: "true", retro: "pulse" },
				{ name: "mini-stuck", when: "true", retro: "mini" },
			]);
			expect(loaded?.suggestions).toEqual([
				{ name: "a", when: "true", at: "turn", message: "hi" },
				{ name: "pool", when: "true", items: ["one", "two"], wrapWith: ">> {item}" },
			]);
			writeFileSync(path, 'rules: []\nsuggestions:\n  - { name: a, when: "true", at: run, message: hi }\n');
			expect(() => loadConfig(path)).toThrow(/at must be/);
			writeFileSync(path, 'rules: []\nsuggestions:\n  - { name: a, when: "true", retro: pulse }\n');
			expect(() => loadConfig(path)).toThrow(/top-level 'retros:'/);
			const poolFile = join(dir, "suggestions.json");
			writeFileSync(poolFile, JSON.stringify({ items: ["alpha", "beta"], others: ["parked"] }));
			writeFileSync(path, `rules: []\nsuggestions:\n  - { name: reflect, when: "true", itemsFile: "${poolFile}" }\n`);
			expect(loadConfig(path)?.suggestions).toEqual([
				{ name: "reflect", when: "true", itemsFile: poolFile, items: ["alpha", "beta"] },
			]);
			writeFileSync(path, 'rules: []\nsuggestions:\n  - { name: a, when: "true", message: hi, items: [one] }\n');
			expect(() => loadConfig(path)).toThrow(/exactly one of 'message', 'items', or 'itemsFile'/);
			writeFileSync(path, 'rules: []\nsuggestions:\n  - { name: a, when: "true" }\n');
			expect(() => loadConfig(path)).toThrow(/exactly one of 'message', 'items', or 'itemsFile'/);
			writeFileSync(path, 'rules: []\nretros:\n  - { name: dup, when: "true" }\nsuggestions:\n  - { name: dup, when: "true", message: hi }\n');
			expect(() => loadConfig(path)).toThrow(/duplicate nudge name/);
		} finally { rmSync(dir, { recursive: true, force: true }); }
	});

	test("turn-start suggestion fires on the cooldown, skips automated prompts and never fires after tool results", async () => {
		const branch: unknown[] = [];
		const { handlers, ctx, cleanup } = await boot(
			'rules: []\nsuggestions:\n  - name: guide\n    at: turn\n    when: turns == 0 || turns_since_suggestion >= 2\n    message: keep DRW in mind\n',
			branch,
		);
		try {
			const event = { reason: "prompt", systemPrompt: ["base"], prompt: "hello" };
			expect(handlers.before_agent_start(event, ctx)).toEqual({
				message: { customType: "session-governor-suggestion", content: "keep DRW in mind", display: true },
			});
			branch.push(user("one"));
			expect(handlers.before_agent_start(event, ctx)).toBeUndefined();
			branch.push(user("two"));
			expect(handlers.before_agent_start({ ...event, prompt: "<!-- session:abc --> Turn Retro" }, ctx)).toBeUndefined();
			expect(handlers.before_agent_start({ ...event, reason: "revive" }, ctx)).toBeUndefined();
			expect(handlers.before_agent_start(event, ctx)?.message?.content).toBe("keep DRW in mind");
			handlers.agent_start({}, ctx);
			for (let i = 0; i < 3; i++) expect(handlers.tool_result({}, ctx)).toBeUndefined();
		} finally { cleanup(); }
	});

	test("run_tool_errors counts error results, resets with each run, and calls_since sets the cooldown", async () => {
		const { handlers, ctx, cleanup } = await boot(
			'rules: []\nsuggestions:\n  - name: fix\n    when: run_tool_errors >= 2 && calls_since["fix"] >= 3 && turns_since["fix"] >= 0\n    message: slow down\n',
		);
		try {
			handlers.agent_start({}, ctx);
			expect(handlers.tool_result({ isError: true }, ctx)).toBeUndefined();
			expect(handlers.tool_result({ isError: false }, ctx)).toBeUndefined();
			expect(handlers.tool_result({ isError: true }, ctx)).toEqual({ additionalContext: "slow down" });
			expect(handlers.tool_result({ isError: true }, ctx)).toBeUndefined();
			handlers.agent_start({}, ctx);
			expect(handlers.tool_result({ isError: true }, ctx)).toBeUndefined(); // one error in the new run
			expect(handlers.tool_result({ isError: true }, ctx)).toEqual({ additionalContext: "slow down" }); // two errors, cooldown over
		} finally { cleanup(); }
	});

	test("top-level retro emits retro:fire once per cooldown instead of delivering text", async () => {
		setSystemTime(new Date("2026-12-01T10:00:00Z"));
		const { handlers, ctx, emitted, cleanup } = await boot(
			'rules: []\nretros:\n  - name: pulse\n    when: \'since_min["pulse"] >= 5.0 && calls_since["pulse"] >= 3\'\n',
		);
		try {
			handlers.agent_start({}, ctx);
			for (let i = 0; i < 4; i++) expect(handlers.tool_result({}, ctx)).toBeUndefined();
			expect(emitted).toEqual([]);
			setSystemTime(new Date("2026-12-01T10:05:00Z"));
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			expect(emitted).toEqual([{ channel: "retro:fire", data: { name: "pulse", retro: "pulse" } }]);
			for (let i = 0; i < 4; i++) handlers.tool_result({}, ctx);
			expect(emitted).toHaveLength(1);
			setSystemTime(new Date("2026-12-01T10:10:00Z"));
			handlers.tool_result({}, ctx);
			expect(emitted).toHaveLength(2);
		} finally { cleanup(); }
	});

	test("suggestion with items pool picks randomly without immediate repeat and applies wrapWith", async () => {
		const { handlers, ctx, cleanup } = await boot(
			'rules: []\nsuggestions:\n  - name: reflect\n    when: \'calls_since["reflect"] >= 1\'\n    wrapWith: "PAUSE: {item}"\n    items:\n      - Question A\n      - Question B\n',
		);
		try {
			handlers.agent_start({}, ctx);
			const first = handlers.tool_result({}, ctx)?.additionalContext as string;
			const second = handlers.tool_result({}, ctx)?.additionalContext as string;
			expect(first).toMatch(/^PAUSE: Question [AB]$/);
			expect(second).toMatch(/^PAUSE: Question [AB]$/);
			expect(second).not.toBe(first);
		} finally { cleanup(); }
	});

	test("arbitrary totems via governor:mark drive calls_since and since_min for any custom key", async () => {
		setSystemTime(new Date("2026-12-01T10:00:00Z"));
		const { handlers, ctx, emitBus, cleanup } = await boot(
			'rules: []\nsuggestions:\n  - name: after-build\n    when: \'calls_since["build-passed"] >= 2\'\n    message: "time to re-verify"\n',
		);
		try {
			handlers.agent_start({}, ctx);
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			emitBus("governor:mark", { name: "build-passed" });
			expect(handlers.tool_result({}, ctx)).toBeUndefined();
			expect(handlers.tool_result({}, ctx)).toEqual({ additionalContext: "time to re-verify" });
		} finally { cleanup(); }
	});
});

const env = createEnvironment();
const vars = (over: Partial<RuleVars> = {}): RuleVars => ({
	turns_since_suggestion: 3n,
	mins_since_suggestion: 5,
	turns_since_retro: 3n,
	mins_since_retro: 5,
	mins_since_nudge: 5,
	since_min: {},
	calls_since: {},
	turns_since: {},
	run_tool_errors: 0n,
	turns_since_prune: 3n,
	prunable: 0n,
	shakeable: 0n,
	blocked_streak: 0n,
	attempts_on_goal: 0n,
	quiet_tool_calls: 0n,
	cost: 0.5,
	tokens: 20_000n,
	context_window: 200_000n,
	context_pct: 10,
	turns: 3n,
	elapsed_min: 5,
	model: "anthropic/claude-opus-5.5",
	agent: "main",
	afk: false,
	...over,
});
const fresh = (): ShiftState => ({ fired: new Set(), paused: false });

describe("prunable", () => {
	const tr = (timestamp: number, chars: number) =>
		({ role: "toolResult", timestamp, toolCallId: `t${timestamp}`, toolName: "read", content: [{ type: "text", text: "x".repeat(chars) }] }) as never;
	// EPOCH_SHAPE keeps 900 chars of any result over 2000, plus a ~60-char marker.
	const msgs = [tr(10, 40_000), tr(20, 1_000), tr(30, 40_000), tr(40, 40_000)];

	test("counts only results older than the candidate cut", () => {
		const t = prunableTokens(msgs, 35, undefined);
		expect(t).toBeGreaterThan(19_000);
		expect(t).toBeLessThan(20_000);
	});
	test("subtracts what the current cut already frees", () => {
		expect(prunableTokens(msgs, 35, 15)).toBe(prunableTokens(msgs, 35, undefined) - prunableTokens(msgs, 15, undefined));
	});
	test("zero when the cut cannot advance or no prompt exists", () => {
		expect(prunableTokens(msgs, 35, 35)).toBe(0);
		expect(prunableTokens(msgs, undefined, undefined)).toBe(0);
	});
	test("aggressive shape frees nearly everything and keeps no tail", () => {
		const soft = prunableTokens(msgs, 35, undefined);
		const hard = prunableTokens(msgs, 35, undefined, AGGRESSIVE_EPOCH_SHAPE);
		expect(hard).toBeGreaterThan(soft);
		expect(hard).toBeGreaterThan(19_950);
	});
	test("prune.style loads presets and rejects unknown values", () => {
		const dir = mkdtempSync(join(tmpdir(), "gov-style-"));
		const p = join(dir, "g.yml");
		writeFileSync(p, "prune:\n  style: aggressive\n  debug: true\nrules: []\n");
		const c = loadConfig(p)!;
		expect(c.epochShape).toEqual(AGGRESSIVE_EPOCH_SHAPE);
		expect(c.debug).toBe(true);
		writeFileSync(p, "prune:\n  style: brutal\nrules: []\n");
		expect(() => loadConfig(p)).toThrow(/prune.style/);
	});
	test("rule on prunable compiles and decides prune", () => {
		const r = compileRules(env, [{ name: "p", when: "prunable > 25000 && turns_since_prune >= 2", prune: true, repeat: true }]);
		expect(decide(env, r, vars({ prunable: 24_000n }), fresh()).kind).toBe("none");
		expect(decide(env, r, vars({ prunable: 26_000n }), fresh()).kind).not.toBe("none");
	});
});

describe("isPruneOnly (turn_end filter)", () => {
	test("prune-only rule may fire mid-run", () => {
		const [r] = compileRules(env, [{ name: "p", when: "shakeable > 25000", prune: true, repeat: true }]);
		expect(isPruneOnly(r)).toBe(true);
	});
	test("rules that switch model or effort wait for agent_end", () => {
		const rs = compileRules(env, [
			{ name: "m", when: "true", use: "x", prune: true },
			{ name: "e", when: "true", effort: "low", prune: true },
			{ name: "n", when: "true", use: "x" },
		]);
		expect(rs.map(isPruneOnly)).toEqual([false, false, false]);
	});
});

describe("compileRules", () => {
	test("accepts int literal against double variable", () => {
		expect(compileRules(env, [{ when: "cost > 1", use: "x" }])).toHaveLength(1);
	});
	test("rejects unknown variable at load time", () => {
		expect(() => compileRules(env, [{ name: "typo", when: "costt > 1", use: "x" }])).toThrow(/typo/);
	});
	test("rejects non-bool expression", () => {
		expect(() => compileRules(env, [{ when: "cost", use: "x" }])).toThrow(/must be bool, got double/);
	});
	test("requires at least one of use or prune", () => {
		expect(() => compileRules(env, [{ when: "true" } as never])).toThrow(/needs 'use', 'effort', or 'prune: true'/);
	});
	test("accepts effort-only rule; rejects revert or repeat on it", () => {
		expect(compileRules(env, [{ when: "turns >= 1", effort: "high" }])).toHaveLength(1);
		expect(() => compileRules(env, [{ when: "afk", effort: "low", revert: true }])).toThrow(/'revert' needs 'use'/);
		expect(() => compileRules(env, [{ when: "true", effort: "low", repeat: true }])).toThrow(/repeat/);
	});
	test("accepts prune-only rule", () => {
		expect(compileRules(env, [{ when: "tokens > 100000", prune: true }])).toHaveLength(1);
	});
	test("rejects duplicate rule names", () => {
		expect(() => compileRules(env, [{ name: "a", when: "true", use: "x" }, { name: "a", when: "true", use: "y" }])).toThrow(/duplicate/);
	});
});

describe("decide", () => {
	const rules = compileRules(env, [
		{ name: "budget", when: 'cost > 1.0 && model.startsWith("anthropic/claude-opus")', use: "sonnet" },
		{ name: "big", when: "tokens > 100000", use: "haiku" },
	]);
	test("no rule matches below thresholds", () => {
		expect(decide(env, rules, vars(), fresh()).kind).toBe("none");
	});
	test("first match wins in order", () => {
		const d = decide(env, rules, vars({ cost: 1.2, tokens: 150_000n }), fresh());
		expect(d.kind === "switch" && d.rule.name).toBe("budget");
	});
	test("fired rules are skipped (one-way ratchet)", () => {
		const s = fresh();
		s.fired.add("budget");
		const d = decide(env, rules, vars({ cost: 1.2, tokens: 150_000n }), s);
		expect(d.kind === "switch" && d.rule.name).toBe("big");
	});
	test("paused engine never decides", () => {
		expect(decide(env, rules, vars({ cost: 9 }), { ...fresh(), paused: true }).kind).toBe("none");
	});
	test("runtime error is reported, not thrown", () => {
		const r = compileRules(env, [{ name: "div", when: "1 / (turns - turns) > 0", use: "x" }]);
		expect(decide(env, r, vars(), fresh()).kind).toBe("error");
	});
});

describe("effort schedule (decaying-effort port)", () => {
	const rules = compileRules(env, [
		{ name: "e1", when: "turns >= 1", effort: "xhigh" },
		{ name: "e2", when: "turns >= 2", effort: "high" },
		{ name: "budget", when: "cost > 1", use: "sonnet" },
	]);
	test("steps one level per evaluation in rule order", () => {
		const s = fresh();
		const d1 = decide(env, rules, vars({ turns: 2n }), s);
		expect(d1.kind === "switch" && d1.rule.name).toBe("e1");
		s.fired.add("e1");
		const d2 = decide(env, rules, vars({ turns: 2n }), s);
		expect(d2.kind === "switch" && d2.rule.name).toBe("e2");
	});
	test("manual /model pause skips model rules but not effort or prune rules", () => {
		const r = compileRules(env, [
			{ name: "budget", when: "cost > 1", use: "sonnet" },
			{ name: "cut", when: "tokens > 10", prune: true, repeat: true },
			{ name: "e", when: "turns >= 1", effort: "auto" },
		]);
		const s = { ...fresh(), paused: true };
		const d1 = decide(env, r, vars({ cost: 2, tokens: 20n, turns: 1n }), s);
		expect(d1.kind === "switch" && d1.rule.name).toBe("cut");
		const d2 = decide(env, r, vars({ cost: 2, tokens: 5n, turns: 1n }), s);
		expect(d2.kind === "switch" && d2.rule.name).toBe("e");
	});
	test("manual /model pause does not revert an applied rule", () => {
		const r = compileRules(env, [{ name: "away", when: "afk", use: "@smol", revert: true }]);
		const s = { ...fresh(), paused: true, applied: { rule: "away", from: "p/opus" } };
		expect(decide(env, r, vars({ afk: false }), s).kind).toBe("none");
	});
	test("effortPaused skips effort-only rules but not model rules", () => {
		const s = { ...fresh(), effortPaused: true };
		const d = decide(env, rules, vars({ turns: 2n, cost: 2 }), s);
		expect(d.kind === "switch" && d.rule.name).toBe("budget");
	});
	test("restoreState replays effort, effort-paused, reset", () => {
		const e = (data: object) => ({ type: "custom", customType: ENTRY_TYPE, data });
		const s = restoreState([e({ event: "effort", rule: "e1", effort: "xhigh", effortSet: "high" }), e({ event: "effort-paused" })]);
		expect(s.fired.has("e1")).toBe(true);
		expect(s.lastEffort).toBe("high");
		expect(s.effortPaused).toBe(true);
		const r = restoreState([e({ event: "effort", rule: "e1", effortSet: "high" }), e({ event: "reset" })]);
		expect(r.effortPaused).toBe(false);
		expect(r.lastEffort).toBeUndefined();
	});
	test("configuredEffort reads the latest thinking_level_change selector", () => {
		expect(configuredEffort([{ type: "thinking_level_change", configured: "auto" }, { type: "message" }])).toBe("auto");
		expect(configuredEffort([{ type: "thinking_level_change" }])).toBeUndefined();
		expect(configuredEffort([])).toBeUndefined();
	});
});

describe("revert rules", () => {
	const rules = compileRules(env, [
		{ name: "away", when: "afk", use: "@smol", revert: true },
		{ name: "budget", when: "cost > 1", use: "sonnet" },
	]);
	test("afk true → switch; rule not ratcheted", () => {
		const d = decide(env, rules, vars({ afk: true }), fresh());
		expect(d.kind === "switch" && d.rule.revert).toBe(true);
	});
	test("while applied and still true → none, even if another rule matches", () => {
		const s = { ...fresh(), applied: { rule: "away", from: "p/opus" } };
		expect(decide(env, rules, vars({ afk: true, cost: 5 }), s).kind).toBe("none");
	});
	test("condition false → revert to original model", () => {
		const s = { ...fresh(), applied: { rule: "away", from: "p/opus" } };
		expect(decide(env, rules, vars({ afk: false }), s)).toEqual({ kind: "revert", rule: "away", to: "p/opus" });
	});
	test("applied rule removed from config → revert", () => {
		const s = { ...fresh(), applied: { rule: "gone", from: "p/opus" } };
		expect(decide(env, rules, vars({ afk: true }), s).kind).toBe("revert");
	});
	test("restoreState: switched(revert) → applied; reverted → cleared and re-armed", () => {
		const e = (data: object) => ({ type: "custom", customType: ENTRY_TYPE, data });
		const on = restoreState([e({ event: "switched", rule: "away", revert: true, from: "p/opus", to: "p/smol", previousEffort: "high" })]);
		expect(on.applied).toEqual({ rule: "away", from: "p/opus", effort: "high" });
		expect(on.fired.has("away")).toBe(false);
		const off = restoreState([
			e({ event: "switched", rule: "away", revert: true, from: "p/opus", to: "p/smol" }),
			e({ event: "reverted", rule: "away", to: "p/opus" }),
		]);
		expect(off.applied).toBeUndefined();
		expect(off.lastProgrammatic).toBe("p/opus");
	});
});

describe("session readers", () => {
	const msg = (message: object) => ({ type: "message", message });
	const branch = [
		msg({ role: "user" }),
		msg({ role: "assistant", usage: { cost: { total: 0.25 } } }),
		msg({ role: "toolResult", toolName: "task", details: { usage: { cost: { total: 0.5 } } } }),
		msg({ role: "toolResult", toolName: "read", details: { usage: { cost: { total: 99 } } } }),
		msg({ role: "user" }),
		{ type: "thinking_level_change" },
	];
	test("cost counts assistant + task subagent only", () => expect(branchCost(branch)).toBeCloseTo(0.75));
	test("turns counts user messages", () => expect(branchTurns(branch)).toBe(2));

	test("restoreState replays switched, paused, reset", () => {
		const e = (data: object) => ({ type: "custom", customType: ENTRY_TYPE, data });
		const s = restoreState([
			e({ event: "switched", rule: "budget", to: "p/sonnet" }),
			e({ event: "skipped", rule: "big" }),
			e({ event: "paused" }),
		]);
		expect([...s.fired]).toEqual(["budget", "big"]);
		expect(s.paused).toBe(true);
		expect(s.lastProgrammatic).toBe("p/sonnet");
		const r = restoreState([e({ event: "switched", rule: "budget", to: "p/sonnet" }), e({ event: "reset" })]);
		expect(r.fired.size).toBe(0);
		expect(r.lastProgrammatic).toBeUndefined();
	});

	test("restoreState replays pruned cut and legacy model-shift entries", () => {
		const g = (data: object) => ({ type: "custom", customType: ENTRY_TYPE, data });
		const m = (data: object) => ({ type: "custom", customType: "model-shift", data });
		const s = restoreState([
			m({ event: "switched", rule: "legacy-rule", to: "p/sonnet" }),
			g({ event: "pruned", rule: "epoch-rule", cutTs: 12345 }),
		]);
		expect(s.lastProgrammatic).toBe("p/sonnet");
		expect(s.cut).toEqual({ rule: "epoch-rule", cutTs: 12345 });
		expect(s.fired.has("epoch-rule")).toBe(true);
	});
});

describe("loadConfig", () => {
	const dir = mkdtempSync(join(tmpdir(), "governor-"));
	test("missing file → inert", () => expect(loadConfig(join(dir, "nope.yml"))).toBeUndefined());
	test("YAML with CEL quoting parses", () => {
		const p = join(dir, "c.yml");
		writeFileSync(p, `rules:\n  - name: budget\n    when: 'cost > 1 && model.startsWith("anthropic/claude-opus")'\n    use: '@smol'\n`);
		const c = loadConfig(p)!;
		expect(c.enabled).toBe(true);
		expect(c.agents).toEqual(["main"]);
		expect(compileRules(env, c.rules)[0].use).toBe("@smol");
	});
	test("rules must be a list", () => {
		const p = join(dir, "bad.yml");
		writeFileSync(p, "rules: nope\n");
		expect(() => loadConfig(p)).toThrow(/list/);
	});
	test("afterCompaction must be a non-empty selector", () => {
		const p = join(dir, "bad-target.yml");
		for (const value of ["false", "[]", "null", "'  '"]) {
			writeFileSync(p, `afterCompaction: ${value}\n`);
			expect(() => loadConfig(p)).toThrow(/afterCompaction.*non-empty/);
		}
	});
});

describe("stallStreak", () => {
	const stall = (errorMessage: string) => ({ role: "assistant", stopReason: "error", errorMessage }) as never as AgentMessage;
	const ok = { role: "assistant", stopReason: "stop" } as never as AgentMessage;
	const user = { role: "user" } as never as AgentMessage;

	test("counts trailing idle and first-event watchdog kills", () => {
		const wire = [user, ok, stall("OpenAI responses stream stalled while waiting for the next event"), stall("OpenAI responses stream timed out while waiting for the first event")] as never as AgentMessage[];
		expect(stallStreak(wire)).toBe(2);
	});

	test("a successful assistant message or user entry breaks the streak", () => {
		const a = [user, stall("OpenAI responses stream stalled while waiting for the next event"), ok] as never as AgentMessage[];
		expect(stallStreak(a)).toBe(0);
		const b = [stall("OpenAI responses stream stalled while waiting for the next event"), user] as never as AgentMessage[];
		expect(stallStreak(b)).toBe(0);
	});

	test("non-stall provider errors do not count", () => {
		const wire = [stall("OpenAI responses stream stalled while waiting for the next event"), stall("HTTP 500 Internal Server Error")] as never as AgentMessage[];
		expect(stallStreak(wire)).toBe(0);
	});

	test("empty wire is zero", () => {
		expect(stallStreak([])).toBe(0);
	});
});
