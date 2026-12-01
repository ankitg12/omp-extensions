import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import agentSuggester from "../agent-suggester.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-suggester-turn-"));
const cfgPath = join(dir, "agent-suggester.yml");
writeFileSync(
	cfgPath,
	[
		"# yaml-language-server: $schema=./schemas/agent-suggester.schema.json",
		"trigger: turn",
		"everyNTurns: 2",
		"picker: all",
		"items:",
		"  - Check ~/Notes/tools-manifest.md before scripting.",
		"  - RTFM before reading upstream source.",
		"",
	].join("\n"),
);

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

type Renderer = (msg: { content: unknown }, opts: unknown, theme: { fg: (c: string, s: string) => string }) => {
	render: (width: number) => string[];
};

function load(branch: unknown[] = []): {
	handlers: Record<string, Handler[]>;
	renderers: Record<string, Renderer>;
	scheduled: () => number;
	restore: () => void;
} {
	const prev = process.env.AGENT_SUGGESTER_CONFIG;
	process.env.AGENT_SUGGESTER_CONFIG = cfgPath;
	const handlers: Record<string, Handler[]> = {};
	const renderers: Record<string, Renderer> = {};
	const pi = {
		setLabel: () => undefined,
		registerMessageRenderer: (type: string, fn: Renderer) => {
			renderers[type] = fn;
		},
		on: (event: string, handler: Handler) => {
			handlers[event] = [...(handlers[event] ?? []), handler];
		},
		registerCommand: () => undefined,
		sendUserMessage: () => undefined,
		appendEntry: (customType: string, data: unknown) => {
			branch.push({ type: "custom", customType, data });
		},
	};
	try {
		agentSuggester(pi as never);
	} finally {
		if (prev === undefined) delete process.env.AGENT_SUGGESTER_CONFIG;
		else process.env.AGENT_SUGGESTER_CONFIG = prev;
	}
	let count = 0;
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = (() => {
		count++;
		return realSetTimeout(() => undefined, 0);
	}) as unknown as typeof setTimeout;
	return {
		handlers,
		renderers,
		scheduled: () => count,
		restore: () => {
			globalThis.setTimeout = realSetTimeout;
		},
	};
}

test("turn mode arms no timers and injects via before_agent_start every N turns", async () => {
	const { handlers, renderers, scheduled, restore } = load();
	try {
		const mainCtx = { agent: { kind: "main", depth: 0 }, hasUI: false };
		await handlers.session_start?.[0]?.({}, mainCtx);
		expect(scheduled()).toBe(0);

		const r1 = (await handlers.before_agent_start?.[0]?.({ prompt: "fix foo" }, mainCtx)) as
			| { message?: { customType: string; content: string; display: boolean } }
			| undefined;
		expect(r1?.message?.customType).toBe("agent-suggester");
		expect(r1?.message?.display).toBe(true);
		expect(r1?.message?.content).toContain("As you work on this, keep in mind:");
		expect(r1?.message?.content).toContain("- Check ~/Notes/tools-manifest.md");
		expect(r1?.message?.content).toContain("- RTFM before reading upstream source.");

		const rendered = renderers["agent-suggester"]?.(
			{ content: r1?.message?.content ?? "" },
			{ expanded: false },
			{ fg: (_c, s) => s },
		)?.render(100);
		expect(rendered?.[0]).toBe("│ [agent-suggester → agent]");
		expect(rendered?.join("\n")).toContain("Check ~/Notes/tools-manifest.md");

		const retroRes = await handlers.before_agent_start?.[0]?.({ prompt: "<!-- session:abc -->\nRetro" }, mainCtx);
		expect(retroRes).toBeUndefined();

		const r2 = await handlers.before_agent_start?.[0]?.({ prompt: "next question" }, mainCtx);
		expect(r2).toBeUndefined();

		const r3 = (await handlers.before_agent_start?.[0]?.({ prompt: "third question" }, mainCtx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r3?.message?.content).toContain("As you work on this, keep in mind:");

		await handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		restore();
	}
});

test("turn mode stays silent for subagents", async () => {
	const { handlers, restore } = load();
	try {
		const subCtx = { agent: { kind: "sub", depth: 1 }, hasUI: false };
		await handlers.session_start?.[0]?.({}, subCtx);
		const res = await handlers.before_agent_start?.[0]?.({ prompt: "subtask" }, subCtx);
		expect(res).toBeUndefined();
		await handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		restore();
	}
});

test("turn mode skips mid-run steering batches without advancing turnCount", async () => {
	const { handlers, restore } = load();
	try {
		const mainCtx = { agent: { kind: "main", depth: 0 }, hasUI: false };
		await handlers.session_start?.[0]?.({}, mainCtx);

		// Turn 1: injects (everyNTurns=2)
		const r1 = (await handlers.before_agent_start?.[0]?.({ prompt: "turn 1" }, mainCtx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r1?.message?.content).toContain("As you work on this, keep in mind:");

		// Agent loop starts; mid-run steering fires before_agent_start without another agent_start
		await handlers.agent_start?.[0]?.({}, mainCtx);
		const steer1 = await handlers.before_agent_start?.[0]?.({ prompt: "steer while busy" }, mainCtx);
		expect(steer1).toBeUndefined();
		const steer2 = await handlers.before_agent_start?.[0]?.({ prompt: "second steer while busy" }, mainCtx);
		expect(steer2).toBeUndefined();
		await handlers.agent_end?.[0]?.({}, mainCtx);

		// Turn 2 after agent_end: skipped because everyNTurns=2 (steering did not advance turnCount)
		const r2 = await handlers.before_agent_start?.[0]?.({ prompt: "turn 2" }, mainCtx);
		expect(r2).toBeUndefined();

		// Turn 3: injects
		const r3 = (await handlers.before_agent_start?.[0]?.({ prompt: "turn 3" }, mainCtx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r3?.message?.content).toContain("As you work on this, keep in mind:");

		// Transcript replacement without agent_end (e.g. /clear) resets inAgentRun and turnCount
		await handlers.agent_start?.[0]?.({}, mainCtx);
		await handlers.session_clear?.[0]?.({}, mainCtx);
		const afterClear1 = (await handlers.before_agent_start?.[0]?.({ prompt: "turn 1 after clear" }, mainCtx)) as
			| { message?: { content: string } }
			| undefined;
		expect(afterClear1?.message?.content).toContain("As you work on this, keep in mind:");
		const afterClear2 = await handlers.before_agent_start?.[0]?.({ prompt: "turn 2 after clear" }, mainCtx);
		expect(afterClear2).toBeUndefined();

		await handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		restore();
	}
});

test("session reload/resume preserves turnCount across session_start", async () => {
	const branch: unknown[] = [];
	const ctx = {
		agent: { kind: "main", depth: 0 },
		hasUI: false,
		sessionManager: { getBranch: () => branch },
	};

	// First session instance: turn 1 injects (everyNTurns=2) and persists turnCount=1
	const first = load(branch);
	try {
		await first.handlers.session_start?.[0]?.({}, ctx);
		const r1 = (await first.handlers.before_agent_start?.[0]?.({ prompt: "turn 1" }, ctx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r1?.message?.content).toContain("As you work on this, keep in mind:");
		await first.handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		first.restore();
	}

	// Reloaded/resumed instance: restores turnCount=1 -> next prompt is turn 2 (skipped), then turn 3 (injects)
	const resumed = load(branch);
	try {
		await resumed.handlers.session_start?.[0]?.({}, ctx);
		expect(await resumed.handlers.before_agent_start?.[0]?.({ prompt: "turn 2 after reload" }, ctx)).toBeUndefined();
		const r3 = (await resumed.handlers.before_agent_start?.[0]?.({ prompt: "turn 3 after reload" }, ctx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r3?.message?.content).toContain("As you work on this, keep in mind:");
		await resumed.handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		resumed.restore();
	}
});

test("resuming pre-existing session without custom state falls back to counting user messages", async () => {
	const branch: unknown[] = [
		{ type: "message", message: { role: "user", content: "first real turn" } },
		{ type: "message", message: { role: "user", content: "<!-- session:abc --> Turn Retro" } },
	];
	const ctx = {
		agent: { kind: "main", depth: 0 },
		hasUI: false,
		sessionManager: { getBranch: () => branch },
	};
	const { handlers, restore } = load(branch);
	try {
		await handlers.session_start?.[0]?.({}, ctx);
		// Fallback counted 1 real user turn (skipped retro) -> next prompt is turn 2 (skipped by everyNTurns=2)
		expect(await handlers.before_agent_start?.[0]?.({ prompt: "turn 2" }, ctx)).toBeUndefined();
		const r3 = (await handlers.before_agent_start?.[0]?.({ prompt: "turn 3" }, ctx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r3?.message?.content).toContain("As you work on this, keep in mind:");
		await handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		restore();
	}
});

test("trigger: both injects at turn start and also arms the periodic timer", async () => {
	writeFileSync(
		cfgPath,
		[
			"trigger: both",
			"everyNTurns: 2",
			"picker: all",
			"items:",
			"  - Check ~/Notes/tools-manifest.md before scripting.",
			"",
		].join("\n"),
	);
	const { handlers, scheduled, restore } = load();
	try {
		const mainCtx = { agent: { kind: "main", depth: 0 }, hasUI: false };
		await handlers.session_start?.[0]?.({}, mainCtx);
		expect(scheduled()).toBeGreaterThanOrEqual(1);
		const r1 = (await handlers.before_agent_start?.[0]?.({ prompt: "turn 1" }, mainCtx)) as
			| { message?: { content: string } }
			| undefined;
		expect(r1?.message?.content).toContain("As you work on this, keep in mind:");
		expect(await handlers.before_agent_start?.[0]?.({ prompt: "turn 2" }, mainCtx)).toBeUndefined();
		await handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		restore();
	}
});

test("everyNTurns: 0 disables turn-mode injection", async () => {
	writeFileSync(
		cfgPath,
		[
			"trigger: turn",
			"everyNTurns: 0",
			"picker: all",
			"items:",
			"  - Check ~/Notes/tools-manifest.md before scripting.",
			"",
		].join("\n"),
	);
	const { handlers, restore } = load();
	try {
		const mainCtx = { agent: { kind: "main", depth: 0 }, hasUI: false };
		await handlers.session_start?.[0]?.({}, mainCtx);
		expect(await handlers.before_agent_start?.[0]?.({ prompt: "turn 1" }, mainCtx)).toBeUndefined();
		expect(await handlers.before_agent_start?.[0]?.({ prompt: "turn 2" }, mainCtx)).toBeUndefined();
		await handlers.session_shutdown?.[0]?.({}, {});
	} finally {
		restore();
	}
});
