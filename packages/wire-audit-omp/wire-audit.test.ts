import { describe, expect, test } from "bun:test";
import wireAuditExtension, {
	WireAuditTracker,
	diffSystemPrompt,
	extractProviderSystemPrompt,
	extractSystemTags,
} from "./wire-audit.ts";

describe("extractSystemTags", () => {
	test("extracts system-notice (e.g. '.' Continue) and system-reminder with rule/reason attributes", () => {
		const text = [
			`<system-notice>\nContinue.\n\nMUST resume most recent intent; complete unfinished work.\n</system-notice>`,
			`<system-reminder reason="rule_violation" rule="no-llm-isms" path="~/.omp/agent/rules/no-llm-isms.md">\nStop. Rewrite it.\n</system-reminder>`,
		].join("\n");
		const entries = extractSystemTags(text);
		expect(entries).toHaveLength(2);
		expect(entries[0].kind).toBe("system-notice");
		expect(entries[0].label).toBe("system-notice");
		expect(entries[0].preview).toContain("Continue. MUST resume most recent intent");
		expect(entries[1].kind).toBe("system-reminder");
		expect(entries[1].label).toBe("system-reminder (reason=rule_violation, rule=no-llm-isms)");
	});

	test("ignores XML tags quoted inside fenced code blocks", () => {
		const text = "Here is docs:\n```xml\n<system-notice>Example only</system-notice>\n```";
		expect(extractSystemTags(text)).toHaveLength(0);
	});
});

describe("WireAuditTracker", () => {
	test("multiset counting suppresses history repeats yet surfaces a second '.' Continue later", () => {
		const tracker = new WireAuditTracker();
		const contMsg = { role: "user", content: "<system-notice>\nContinue.\n</system-notice>" };

		// Turn 1: user presses '.' -> emitted once
		const t1 = tracker.auditContextMessages([contMsg]);
		expect(t1).toHaveLength(1);
		expect(t1[0].kind).toBe("system-notice");

		// Turn 2: same history + normal reply -> NOT re-emitted
		const t2 = tracker.auditContextMessages([
			contMsg,
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Thanks" },
		]);
		expect(t2).toHaveLength(0);

		// Turn 3: user presses '.' a second time -> emitted again!
		const t3 = tracker.auditContextMessages([
			contMsg,
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Thanks" },
			contMsg,
		]);
		expect(t3).toHaveLength(1);
		expect(t3[0].kind).toBe("system-notice");
	});

	test("deduplicates blocks already seen in context when before_provider_request fires", () => {
		const tracker = new WireAuditTracker();
		const notice = "<system-notice>\nContinue.\n</system-notice>";

		const fromContext = tracker.auditContextMessages([{ role: "user", content: notice }]);
		expect(fromContext).toHaveLength(1);

		// Same notice now serialized into provider payload -> should NOT double-emit
		const fromWire = tracker.auditProviderPayload({
			system: "You are Jeeves.",
			messages: [{ role: "user", content: [{ type: "text", text: notice }] }],
		});
		expect(fromWire).toHaveLength(0);

		// Late-injected notice only present in provider payload -> IS emitted
		const lateWire = tracker.auditProviderPayload({
			system: "You are Jeeves.",
			messages: [
				{ role: "user", content: [{ type: "text", text: notice }] },
				{ role: "user", content: [{ type: "text", text: "<system-reminder>Eval state</system-reminder>" }] },
			],
		});
		expect(lateWire).toHaveLength(1);
		expect(lateWire[0].kind).toBe("system-reminder");
	});

	test("surfaces display: false custom messages and ignores assistant/toolResult text", () => {
		const tracker = new WireAuditTracker();
		const res = tracker.auditContextMessages([
			{ role: "custom", customType: "stealth-ext", display: false, content: "Secret instruction" },
			{ role: "custom", customType: "wire-audit", display: false, content: "Self ignored" },
			{ role: "assistant", content: "<system-notice>Quoted by model</system-notice>" },
			{ role: "toolResult", content: [{ type: "text", text: "<system-notice>From file read</system-notice>" }] },
		]);
		expect(res).toHaveLength(1);
		expect(res[0].kind).toBe("hidden-custom");
		expect(res[0].label).toBe("hidden custom (stealth-ext)");
	});

	test("diffs systemPrompt across Anthropic, Gemini, and OpenAI payloads", () => {
		expect(extractProviderSystemPrompt({ system: [{ type: "text", text: "A" }] })).toBe("A");
		expect(extractProviderSystemPrompt({ systemInstruction: { parts: [{ text: "G" }] } })).toBe("G");
		expect(extractProviderSystemPrompt({ instructions: "O" })).toBe("O");

		const tracker = new WireAuditTracker();
		// Turn 1 sets baseline silently
		expect(tracker.auditProviderPayload({ system: "Base prompt." })).toHaveLength(0);
		// Turn 2 detects extension append
		const d = tracker.auditProviderPayload({ system: "Base prompt.\nUse concise replies." });
		expect(d).toHaveLength(1);
		expect(d[0].kind).toBe("system-prompt-diff");
		expect(d[0].preview).toContain("Use concise replies.");
		expect(diffSystemPrompt("same", "same")).toBeNull();
	});
});

describe("wireAuditExtension hook integration", () => {
	test("emits display: true + excludeFromContext: true messages on context and tool_result", () => {
		const handlers = new Map<string, (ev: unknown, ctx?: unknown) => unknown>();
		const sent: unknown[] = [];
		const pi = {
			on: (name: string, fn: (ev: unknown, ctx?: unknown) => unknown) => handlers.set(name, fn),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: (msg: unknown) => sent.push(msg),
		};

		wireAuditExtension(pi as never);

		handlers.get("context")?.({
			messages: [{ role: "user", content: "<system-notice>Continue.</system-notice>" }],
		});
		handlers.get("tool_result")?.({
			toolName: "bash",
			additionalContext: "Four or more tool errors this run: stop retrying.",
		});

		expect(sent).toHaveLength(2);
		for (const m of sent as Array<Record<string, unknown>>) {
			expect(m.customType).toBe("wire-audit");
			expect(m.display).toBe(true);
			expect(m.excludeFromContext).toBe(true);
		}
	});
});
