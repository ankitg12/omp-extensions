import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import agentSuggester from "../agent-suggester.ts";

const dir = mkdtempSync(join(tmpdir(), "agent-suggester-turn-"));
const cfgPath = join(dir, "agent-suggester.json");
writeFileSync(
	cfgPath,
	JSON.stringify({
		trigger: "turn",
		everyNTurns: 2,
		picker: "all",
		items: ["Check ~/Notes/tools-manifest.md before scripting.", "RTFM before reading upstream source."],
	}),
);

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

type Handler = (event: unknown, ctx: unknown) => unknown;

type Renderer = (msg: { content: unknown }, opts: unknown, theme: { fg: (c: string, s: string) => string }) => {
	render: (width: number) => string[];
};

function load(): {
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
