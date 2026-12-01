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
	test("tail-only slicing never replays historical blocks on session resume", () => {
		const tracker = new WireAuditTracker();
		const oldNotice = { role: "developer", content: "<system-notice>\nContinue.\n</system-notice>" };
		const oldReminder = { role: "user", content: "<system-reminder>Today: 2026-12-01</system-reminder>\nHi" };
		const oldCustom = {
			role: "custom",
			customType: "eval-state-context",
			display: false,
			content: "<system-reminder>Old eval state</system-reminder>",
		};
		const newEval = {
			role: "custom",
			customType: "eval-state-context",
			display: false,
			content: "<system-reminder>Fresh eval state</system-reminder>",
		};
		const newContinue = { role: "developer", content: "<system-notice>\nContinue.\n</system-notice>" };

		// Simulates resuming a long session and pressing '.' right after restart
		const res = tracker.auditContextMessages([
			oldReminder,
			oldCustom,
			oldNotice,
			{ role: "assistant", content: "Previous session reply." },
			newEval,
			newContinue,
		]);

		// MUST emit ONLY the 2 new items after the last assistant message — zero history replay!
		expect(res).toHaveLength(2);
		expect(res[0].label).toBe("system-reminder (eval-state-context)");
		expect(res[0].preview).toBe("Fresh eval state");
		expect(res[1].label).toBe("system-notice");
		expect(res[1].preview).toBe("Continue.");
	});

	test("surfaces a second '.' Continue on a later turn once assistant replies", () => {
		const tracker = new WireAuditTracker();
		const contMsg = { role: "developer", content: "<system-notice>\nContinue.\n</system-notice>" };

		const t1 = tracker.auditContextMessages([contMsg]);
		expect(t1).toHaveLength(1);

		// Normal reply without hidden injections -> emits nothing
		const t2 = tracker.auditContextMessages([
			contMsg,
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Thanks" },
		]);
		expect(t2).toHaveLength(0);

		// Second '.' after another assistant reply -> emitted cleanly!
		const t3 = tracker.auditContextMessages([
			contMsg,
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "Thanks" },
			{ role: "assistant", content: "Welcome." },
			contMsg,
		]);
		expect(t3).toHaveLength(1);
		expect(t3[0].kind).toBe("system-notice");
	});

	test("canonical body dedup prevents double-emission across context and before_provider_request (Gemini/Anthropic)", () => {
		const tracker = new WireAuditTracker();
		const evalText = "<system-reminder>\nEval runtime state is host-retained.\n</system-reminder>";
		const contText = "<system-notice>\nContinue.\n</system-notice>";

		// 1. context sees custom eval-state-context + developer Continue
		const fromContext = tracker.auditContextMessages([
			{ role: "assistant", content: "Prior reply" },
			{ role: "custom", customType: "eval-state-context", display: false, content: evalText },
			{ role: "developer", content: contText },
		]);
		expect(fromContext).toHaveLength(2);

		// 2. 20ms later, before_provider_request sees Gemini serialized contents with the same text -> ZERO duplicates!
		const fromWire = tracker.auditProviderPayload({
			systemInstruction: { parts: [{ text: "You are Jeeves." }] },
			contents: [
				{ role: "model", parts: [{ text: "Prior reply" }] },
				{ role: "user", parts: [{ text: `${evalText}\n${contText}` }] },
			],
		});
		expect(fromWire).toHaveLength(0);

		// 3. A genuinely late-injected block not seen in context IS still caught
		const fromLateWire = tracker.auditProviderPayload({
			systemInstruction: { parts: [{ text: "You are Jeeves." }] },
			contents: [
				{ role: "model", parts: [{ text: "Prior reply" }] },
				{ role: "user", parts: [{ text: `${evalText}\n${contText}\n<system-reminder>Late wire note</system-reminder>` }] },
			],
		});
		expect(fromLateWire).toHaveLength(1);
		expect(fromLateWire[0].preview).toBe("Late wire note");
	});

	test("ignores OMP ephemeral side-channel requests and preserves systemPrompt baseline", () => {
		const tracker = new WireAuditTracker();

		// Turn 1 real request sets baseline system prompt
		expect(
			tracker.auditProviderPayload({
				system: "Real base system prompt.",
				messages: [{ role: "user", content: "Hello" }],
			}),
		).toHaveLength(0);

		// Background ephemeral side-channel call (different system prompt + side-channel reminder)
		expect(
			tracker.auditProviderPayload({
				system: "Tiny helper prompt",
				messages: [
					{ role: "assistant", content: "Hi" },
					{
						role: "user",
						content: "<system-reminder>Ephemeral side-channel turn; reuses current conversation context.</system-reminder>",
					},
				],
			}),
		).toHaveLength(0);

		// Next real turn with unchanged real system prompt -> ZERO false systemPrompt diff!
		expect(
			tracker.auditProviderPayload({
				system: "Real base system prompt.",
				messages: [
					{ role: "assistant", content: "Hi" },
					{ role: "user", content: "Next real message" },
				],
			}),
		).toHaveLength(0);
	});

	test("surfaces display: false custom messages and ignores toolResult text", () => {
		const tracker = new WireAuditTracker();
		const res = tracker.auditContextMessages([
			{ role: "assistant", content: "<system-notice>Quoted by model</system-notice>" },
			{ role: "custom", customType: "stealth-ext", display: false, content: "Secret instruction" },
			{ role: "custom", customType: "wire-audit", display: false, content: "Self ignored" },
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
		expect(tracker.auditProviderPayload({ system: "Base prompt." })).toHaveLength(0);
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
			messages: [{ role: "developer", content: "<system-notice>Continue.</system-notice>" }],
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

	test("does not double-emit when turn_start fires between context and before_provider_request", () => {
		const handlers = new Map<string, (ev: unknown, ctx?: unknown) => unknown>();
		const sent: unknown[] = [];
		const pi = {
			on: (name: string, fn: (ev: unknown, ctx?: unknown) => unknown) => handlers.set(name, fn),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			sendMessage: (msg: unknown) => sent.push(msg),
		};

		wireAuditExtension(pi as never);

		const cont = "<system-notice>\nContinue.\n</system-notice>";
		handlers.get("context")?.({ messages: [{ role: "developer", content: cont }] });
		handlers.get("turn_start")?.({});
		handlers.get("before_provider_request")?.({
			payload: { contents: [{ role: "user", parts: [{ text: cont }] }] },
		});

		expect(sent).toHaveLength(1);
	});
});
