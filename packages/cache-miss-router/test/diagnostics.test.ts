import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import {
	BoundedDiskLogger,
	canonicalStringify,
	checkColdTransition,
	compareFingerprints,
	createEphemeralSecret,
	extractFingerprint,
	formatInferenceMessage,
	resolveInferredCause,
	sanitizeRequestId,
	sanitizeStatusCode,
} from "../src/diagnostics-core";
import cacheMissDiagnostics from "../src/diagnostics";

function deepFreeze<T>(obj: T): T {
	if (obj === null || typeof obj !== "object") return obj;
	Object.freeze(obj);
	for (const key of Object.keys(obj as Record<string, unknown>)) {
		const val = (obj as Record<string, unknown>)[key];
		if (val && typeof val === "object" && !Object.isFrozen(val)) {
			deepFreeze(val);
		}
	}
	return obj;
}

describe("diagnostics-core: canonicalStringify and secret hashing", () => {
	test("produces deterministic serialization regardless of key order", () => {
		const objA = { z: 1, a: "hello", m: [3, 2, 1] };
		const objB = { a: "hello", m: [3, 2, 1], z: 1 };
		expect(canonicalStringify(objA).str).toBe(canonicalStringify(objB).str);
	});

	test("preserves array ordering strictly", () => {
		const arrA = ["first", "second"];
		const arrB = ["second", "first"];
		expect(canonicalStringify(arrA).str).not.toBe(canonicalStringify(arrB).str);
	});

	test("guards circular references and excessive depth", () => {
		const circular: any = { a: 1 };
		circular.self = circular;
		const { isOpaque } = canonicalStringify(circular);
		expect(isOpaque).toBe(true);
	});
});

describe("diagnostics-core: fingerprint comparison & controls remainder", () => {
	const secret = createEphemeralSecret();

	test("captures raw.reasoning object, prompt_cache_retention, previous_response_id in remainder", () => {
		const basePayload = {
			messages: [{ role: "user", content: "Hi" }],
			model: "openai/gpt-5",
			reasoning: { effort: "high", depth: 3 },
			prompt_cache_retention: "auto",
			previous_response_id: "resp_123",
		};
		const changedPayload = {
			messages: [{ role: "user", content: "Hi" }],
			model: "openai/gpt-5",
			reasoning: { effort: "low", depth: 3 },
			prompt_cache_retention: "auto",
			previous_response_id: "resp_123",
		};

		const fpBase = extractFingerprint(secret, basePayload);
		const fpChanged = extractFingerprint(secret, changedPayload);
		expect(compareFingerprints(fpBase, fpChanged).controlsChanged).toBe(true);
	});

	test("marks history with >512 messages as opaque", () => {
		const longMessages = Array.from({ length: 513 }, (_, i) => ({
			role: "user",
			content: `Message ${i}`,
		}));
		const fp = extractFingerprint(secret, { messages: longMessages });
		expect(fp.isOpaque).toBe(true);
	});

	test("identical prefix: matches identical payloads without false mutation", () => {
		const payload1 = {
			system: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Hello" }],
			tools: [{ name: "search", description: "Search web" }],
			model: "openai/gpt-5",
		};
		const payload2 = {
			system: "You are a helpful assistant.",
			messages: [{ role: "user", content: "Hello" }],
			tools: [{ name: "search", description: "Search web" }],
			model: "openai/gpt-5",
		};

		const fp1 = extractFingerprint(secret, payload1);
		const fp2 = extractFingerprint(secret, payload2);
		const comp = compareFingerprints(fp1, fp2);

		expect(comp.prefixDiff).toBe("identical");
		expect(comp.systemChanged).toBe(false);
		expect(comp.toolsChanged).toBe(false);
		expect(comp.cacheIdentityChanged).toBe(false);
		expect(comp.controlsChanged).toBe(false);
	});

	test("append-only normal turn: appending messages does NOT flag rewrite", () => {
		const payload1 = {
			messages: [
				{ role: "user", content: "Turn 1" },
				{ role: "assistant", content: "Response 1" },
			],
		};
		const payload2 = {
			messages: [
				{ role: "user", content: "Turn 1" },
				{ role: "assistant", content: "Response 1" },
				{ role: "user", content: "Turn 2" },
			],
		};

		const fp1 = extractFingerprint(secret, payload1);
		const fp2 = extractFingerprint(secret, payload2);
		const comp = compareFingerprints(fp1, fp2);

		expect(comp.prefixDiff).toBe("append_only");
		expect(comp.systemChanged).toBe(false);
		expect(comp.toolsChanged).toBe(false);
	});

	test("tool reorder/edit: detects tool order changes and schema edits", () => {
		const toolA = { name: "toolA", parameters: { type: "object" } };
		const toolB = { name: "toolB", parameters: { type: "object" } };

		const payloadOriginal = { tools: [toolA, toolB] };
		const payloadReordered = { tools: [toolB, toolA] };
		const payloadEdited = {
			tools: [toolA, { name: "toolB", parameters: { type: "object", extra: true } }],
		};

		const fpOriginal = extractFingerprint(secret, payloadOriginal);
		const fpReordered = extractFingerprint(secret, payloadReordered);
		const fpEdited = extractFingerprint(secret, payloadEdited);

		expect(compareFingerprints(fpOriginal, fpReordered).toolsChanged).toBe(true);
		expect(compareFingerprints(fpOriginal, fpEdited).toolsChanged).toBe(true);
	});

	test("system mutation: detects change in system instructions", () => {
		const payload1 = { system: "Rule A" };
		const payload2 = { system: "Rule A and B" };

		const fp1 = extractFingerprint(secret, payload1);
		const fp2 = extractFingerprint(secret, payload2);
		expect(compareFingerprints(fp1, fp2).systemChanged).toBe(true);
	});

	test("history rewrite/removal: distinguishes in-place edits from pruning", () => {
		const msg1 = { role: "user", content: "Q1" };
		const msg2 = { role: "assistant", content: "A1" };
		const msg3 = { role: "user", content: "Q2" };

		const base = { messages: [msg1, msg2, msg3] };
		const rewritten = {
			messages: [msg1, { role: "assistant", content: "A1 modified" }, msg3],
		};
		const pruned = { messages: [msg1, msg2] };

		const fpBase = extractFingerprint(secret, base);
		const fpRewritten = extractFingerprint(secret, rewritten);
		const fpPruned = extractFingerprint(secret, pruned);

		expect(compareFingerprints(fpBase, fpRewritten).prefixDiff).toBe("history_rewrite");
		expect(compareFingerprints(fpBase, fpPruned).prefixDiff).toBe("history_removal");
	});

	test("cache key and reasoning/model changes", () => {
		const base = { promptCacheKey: "key-1", reasoning_effort: "low", model: "model-x" };
		const keyChanged = { promptCacheKey: "key-2", reasoning_effort: "low", model: "model-x" };
		const reasoningChanged = { promptCacheKey: "key-1", reasoning_effort: "high", model: "model-x" };
		const modelChanged = { promptCacheKey: "key-1", reasoning_effort: "low", model: "model-y" };

		const fpBase = extractFingerprint(secret, base);
		const fpKey = extractFingerprint(secret, keyChanged);
		const fpReasoning = extractFingerprint(secret, reasoningChanged);
		const fpModel = extractFingerprint(secret, modelChanged);

		expect(compareFingerprints(fpBase, fpKey).cacheIdentityChanged).toBe(true);
		expect(compareFingerprints(fpBase, fpReasoning).controlsChanged).toBe(true);
		expect(compareFingerprints(fpBase, fpModel).controlsChanged).toBe(true);
	});
});

describe("diagnostics-core: checkColdTransition (OMP 18.1.13 mirror)", () => {
	test("warm-cold usage: detects cold transition when previously warm >=2048", () => {
		const prevCacheRead = 5000;
		const current = { cacheRead: 0, cacheWrite: 3500, input: 500 };
		const res = checkColdTransition(prevCacheRead, current, 0);
		expect(res.isColdMiss).toBe(true);
	});

	test("initial miss suppressed: first turn in session is not flagged as miss", () => {
		const current = { cacheRead: 0, cacheWrite: 4000, input: 1000 };
		const res1 = checkColdTransition(undefined, current, 0);
		expect(res1.isColdMiss).toBe(false);
		expect(res1.reason).toBe("not_previously_warm");

		const res2 = checkColdTransition(1000, current, 0); // below 2048
		expect(res2.isColdMiss).toBe(false);
		expect(res2.reason).toBe("not_previously_warm");
	});

	test("consecutive cold repeat suppressed: does not repeat warning on consecutive cold turns", () => {
		const current = { cacheRead: 0, cacheWrite: 3000, input: 500 };
		const res = checkColdTransition(3000, current, 1);
		expect(res.isColdMiss).toBe(false);
		expect(res.reason).toBe("consecutive_repeat");
	});

	test("partial reuse suppressed: partial cache read is not a cold transition", () => {
		const current = { cacheRead: 1500, cacheWrite: 2000, input: 500 };
		const res = checkColdTransition(4000, current, 0);
		expect(res.isColdMiss).toBe(false);
		expect(res.reason).toBe("has_cache_read");
	});

	test("insufficient total tokens suppressed", () => {
		const current = { cacheRead: 0, cacheWrite: 500, input: 500 };
		const res = checkColdTransition(3000, current, 0);
		expect(res.isColdMiss).toBe(false);
		expect(res.reason).toBe("insufficient_tokens");
	});
});

describe("diagnostics-core: resolveInferredCause and association", () => {
	const secret = createEphemeralSecret();

	test("uncertain association on retries, multiple calls, or absent usage", () => {
		const fp = extractFingerprint(secret, { system: "A" });
		const comp = compareFingerprints(fp, fp);

		// Multiple requests in turn
		const multiReq = resolveInferredCause(comp, {
			isAmbiguous: true,
			isRetryOrMulti: true,
			hasUsage: true,
		});
		expect(multiReq).toBe("uncertain");

		// Absent usage
		const absentUsage = resolveInferredCause(comp, {
			isAmbiguous: false,
			isRetryOrMulti: false,
			hasUsage: false,
		});
		expect(absentUsage).toBe("uncertain");
	});

	test("compaction boundary sets compaction_reset cause", () => {
		const fp = extractFingerprint(secret, { system: "A" });
		const comp = compareFingerprints(fp, fp);

		const cause = resolveInferredCause(comp, {
			isAmbiguous: false,
			isRetryOrMulti: false,
			hasUsage: true,
			compactBoundaryObserved: true,
		});
		expect(cause).toBe("compaction_reset");
	});

	test("unresolved cause when prefix is intact (never asserts eviction)", () => {
		const fp1 = extractFingerprint(secret, { system: "A", messages: [{ role: "user", content: "hi" }] });
		const fp2 = extractFingerprint(secret, { system: "A", messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "ok" }] });
		const comp = compareFingerprints(fp1, fp2);

		const cause = resolveInferredCause(comp, {
			isAmbiguous: false,
			isRetryOrMulti: false,
			hasUsage: true,
		});
		expect(cause).toBe("unresolved");
		const msg = formatInferenceMessage(cause, 3000);
		expect(msg).toContain("[INFERENCE] possible cause: unresolved");
		expect(msg).not.toContain("eviction occurred");
	});
});

describe("diagnostics-core: BoundedDiskLogger", () => {
	test("bounds file retention by records and bytes, handles error without exposing raw error text", async () => {
		const tmpLog = join(tmpdir(), `test-cache-diag-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
		let warningEmitted: string | undefined;

		const logger = new BoundedDiskLogger(tmpLog, 5, 500, w => {
			warningEmitted = w;
		});

		// Append 10 records
		for (let i = 0; i < 10; i++) {
			logger.append({
				timestamp: Date.now(),
				pid: 12345,
				requestId: `req-${i}`,
				statusCode: 200,
				modelHmac: "hmac-model",
				providerHmac: "hmac-prov",
				systemHmac: "hmac-sys",
				toolsHmac: null,
				prefixHmac: "hmac-prefix",
				cacheIdentityHmac: null,
				controlsHmac: null,
				toolCount: 0,
				messageCount: 1,
				cacheRead: 0,
				cacheWrite: 2500,
				inputTokens: 500,
				outputTokens: 100,
				coldTransition: true,
				diagnostic: "unresolved",
			});
		}

		await logger.flush();

		expect(existsSync(tmpLog)).toBe(true);
		expect(statSync(tmpLog).size).toBeLessThanOrEqual(500);

		// Clean up
		if (existsSync(tmpLog)) unlinkSync(tmpLog);

		// Test non-fatal logging failure on blocked path
		const blockFile = join(tmpdir(), `test-cache-blocker-${Date.now()}-${Math.random().toString(36).slice(2)}.tmp`);
		writeFileSync(blockFile, "not a directory", "utf8");
		const badPath = join(blockFile, "cannot_be_dir", "file.jsonl");
		let failWarn: string | undefined;
		const badLogger = new BoundedDiskLogger(badPath, 5, 256 * 1024, w => {
			failWarn = w;
		});
		badLogger.append({
			timestamp: Date.now(),
			pid: 12345,
			requestId: null,
			statusCode: null,
			modelHmac: null,
			providerHmac: null,
			systemHmac: null,
			toolsHmac: null,
			prefixHmac: null,
			cacheIdentityHmac: null,
			controlsHmac: null,
			toolCount: 0,
			messageCount: 0,
			cacheRead: 0,
			cacheWrite: 0,
			inputTokens: 0,
			outputTokens: 0,
			coldTransition: false,
			diagnostic: "test",
		});
		await badLogger.flush();
		expect(failWarn).toBeDefined();
		expect(failWarn).toBe("Cache diagnostics logger write failure (disk I/O error)");
		if (existsSync(blockFile)) unlinkSync(blockFile);
	});
});

// Fake ExtensionAPI for end-to-end integration testing without network
class FakeExtensionAPI {
	public handlers = new Map<string, Array<(event: any, ctx?: any) => Promise<any> | any>>();
	public commands = new Map<string, { description: string; handler: (args: string, ctx: any) => Promise<void> }>();

	on(event: string, handler: (event: any, ctx?: any) => Promise<any> | any): void {
		if (!this.handlers.has(event)) {
			this.handlers.set(event, []);
		}
		this.handlers.get(event)!.push(handler);
	}

	registerCommand(name: string, def: any): void {
		this.commands.set(name, def);
	}

	async emitBeforeProviderRequest(payload: unknown, model?: any): Promise<any> {
		const handlers = this.handlers.get("before_provider_request") ?? [];
		let currentPayload = payload;
		const ctx = { model };
		for (const h of handlers) {
			const res = await h({ type: "before_provider_request", payload: currentPayload }, ctx);
			if (res !== undefined) {
				currentPayload = res;
			}
		}
		return currentPayload;
	}

	async emitAfterProviderResponse(status: number, requestId?: string): Promise<void> {
		const handlers = this.handlers.get("after_provider_response") ?? [];
		for (const h of handlers) {
			await h({ type: "after_provider_response", status, requestId });
		}
	}

	async emitMessageEnd(message: any, notifyCollector: string[]): Promise<void> {
		const handlers = this.handlers.get("message_end") ?? [];
		const ctx = {
			ui: {
				notify: (msg: string, type?: string) => {
					notifyCollector.push(`[${type ?? "info"}] ${msg}`);
				},
			},
		};
		for (const h of handlers) {
			await h({ type: "message_end", message }, ctx);
		}
	}

	async emitTurnEnd(): Promise<void> {
		const handlers = this.handlers.get("turn_end") ?? [];
		for (const h of handlers) {
			await h({ type: "turn_end" });
		}
	}

	async emitSessionEvent(event: string): Promise<void> {
		const handlers = this.handlers.get(event) ?? [];
		for (const h of handlers) {
			await h({ type: event });
		}
	}
	async emitAutoCompactionStart(action: string, reason: string): Promise<void> {
		const handlers = this.handlers.get("auto_compaction_start") ?? [];
		for (const h of handlers) {
			await h({ type: "auto_compaction_start", action, reason });
		}
	}

	async emitAutoCompactionEnd(action: string, aborted = false, skipped = false): Promise<void> {
		const handlers = this.handlers.get("auto_compaction_end") ?? [];
		for (const h of handlers) {
			await h({ type: "auto_compaction_end", action, aborted, skipped, result: undefined, willRetry: false });
		}
	}


	async executeCommand(name: string, notifyCollector: string[]): Promise<void> {
		const cmd = this.commands.get(name);
		if (!cmd) throw new Error(`Command ${name} not registered`);
		const ctx = {
			ui: {
				notify: (msg: string, type?: string) => {
					notifyCollector.push(`[${type ?? "info"}] ${msg}`);
				},
			},
		};
		await cmd.handler("", ctx);
	}
}

describe("diagnostics extension: end-to-end fake ExtensionAPI integration", () => {
	test("payload deep freeze proves zero mutation", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);

		const rawPayload = {
			system: "System prompt instructions",
			messages: [{ role: "user", content: "Classified inquiry" }],
			tools: [{ name: "deep_freeze_test", description: "testing freeze" }],
			model: "test-model",
		};
		const frozen = deepFreeze(rawPayload);

		const returned = await fakeApi.emitBeforeProviderRequest(frozen, { id: "test-model", provider: "anthropic" });
		expect(returned).toBe(frozen);
		expect(Object.isFrozen(frozen)).toBe(true);
	});

	test("non-assistant message_end does NOT clear pending requests", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];

		// Turn begins with a provider request
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-1");

		// Intermediate toolResult or user message fires message_end
		await fakeApi.emitMessageEnd({ role: "toolResult", toolName: "bash" }, notifications);

		// Now the actual assistant message completes
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 4000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		// Succeeded in warm hit evaluation without losing association
		expect(notifications.length).toBe(0);
	});

	test("synthetic assistant all-zero usage does NOT erase warm baseline", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];

		// Turn 1: Warm
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q1" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-1");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 5000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		// Turn 2: Synthetic assistant with all-zero tokens
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q2" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-2");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0 } },
			notifications,
		);

		// Turn 3: Cold miss occurs
		await fakeApi.emitBeforeProviderRequest({ system: "New System", messages: [{ role: "user", content: "Q3" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-3");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 0, cacheWrite: 4000, input: 1000, output: 100 } },
			notifications,
		);

		// Cold miss was still detected because warm baseline was NOT erased by turn 2!
		expect(notifications.length).toBe(1);
		expect(notifications[0]).toContain("Prompt cache cold miss detected");
	});

	test("compaction preserves baseline and flags compaction_reset on next cold miss", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];

		// Turn 1: Warm
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q1" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-1");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 6000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		// Compaction occurs
		await fakeApi.emitSessionEvent("session_compact");

		// Turn 2: Cold transition
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Compacted Q" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-2");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 0, cacheWrite: 4000, input: 1000, output: 100 } },
			notifications,
		);

		expect(notifications.length).toBe(1);
		expect(notifications[0]).toContain("[INFERENCE] possible cause: context compaction boundary reset prefix");
	});
	test("auto_compaction shake action associates history shake cause with trigger reason", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];

		// Turn 1: Warm
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q1" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-1");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 5000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		// Core auto-compaction shake occurs
		await fakeApi.emitAutoCompactionStart("shake", "threshold");
		await fakeApi.emitAutoCompactionEnd("shake", false);

		// Turn 2: Cold transition
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Shaken Q" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-2");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 0, cacheWrite: 4000, input: 1000, output: 100 } },
			notifications,
		);

		expect(notifications.length).toBe(1);
		expect(notifications[0]).toContain(
			"[INFERENCE] possible cause: history shake maintenance rewrote context (trigger: threshold)",
		);
	});
	test("failed or aborted shake does NOT report history shake cause", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];

		// Turn 1: Warm
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q1" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-1");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 5000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		// Core auto-compaction shake starts but aborts without rewriting
		await fakeApi.emitAutoCompactionStart("shake", "threshold");
		await fakeApi.emitAutoCompactionEnd("shake", true);

		// Turn 2: Cold transition with intact prefix
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Q1" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-2");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 0, cacheWrite: 4000, input: 1000, output: 100 } },
			notifications,
		);

		expect(notifications.length).toBe(1);
		expect(notifications[0]).not.toContain("history shake maintenance");
		expect(notifications[0]).toContain("[INFERENCE] possible cause: unresolved");
	});

	test.each(["pending", "skipped", "untrusted-reason"])("shake lifecycle remains conservative: %s", async mode => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];
		const payload = { messages: [{ role: "user", content: "Q1" }] };
		await fakeApi.emitBeforeProviderRequest(payload);
		await fakeApi.emitAfterProviderResponse(200, "req-1");
		await fakeApi.emitMessageEnd({ role: "assistant", usage: { cacheRead: 5000, cacheWrite: 0, input: 500, output: 100 } }, notifications);
		await fakeApi.emitAutoCompactionStart("shake", mode === "untrusted-reason" ? "PRIVATE_SENTINEL_REASON" : "threshold");
		if (mode !== "pending") await fakeApi.emitAutoCompactionEnd("shake", false, mode === "skipped");
		await fakeApi.emitBeforeProviderRequest(payload);
		await fakeApi.emitAfterProviderResponse(200, "req-2");
		await fakeApi.emitMessageEnd({ role: "assistant", usage: { cacheRead: 0, cacheWrite: 4000, input: 1000, output: 100 } }, notifications);
		expect(notifications).toHaveLength(1);
		expect(notifications[0]).not.toContain("PRIVATE_SENTINEL_REASON");
		if (mode === "untrusted-reason") expect(notifications[0]).toContain("history shake maintenance");
		else expect(notifications[0]).toContain("possible cause: unresolved");
	});



	test("turn_end clears pending uncompleted requests on aborted turn", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);
		const notifications: string[] = [];

		// Aborted turn: request sent but no assistant response before turn_end
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Aborted" }] });
		await fakeApi.emitTurnEnd();

		// Next turn is clean
		await fakeApi.emitBeforeProviderRequest({ messages: [{ role: "user", content: "Fresh" }] });
		await fakeApi.emitAfterProviderResponse(200, "req-fresh");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 4000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		expect(notifications.length).toBe(0);
	});

	test("status command /cache-diagnostics shows telemetry and boundary warning", async () => {
		const fakeApi = new FakeExtensionAPI();
		cacheMissDiagnostics(fakeApi as any);

		const notifications: string[] = [];
		await fakeApi.executeCommand("cache-diagnostics", notifications);

		expect(notifications.length).toBe(1);
		const output = notifications[0];
		expect(output).toContain("Prompt Cache Diagnostics (Passive Mode)");
		expect(output).toContain("Log File:");
		expect(output).toContain(join(".omp", "logs", "cache-diagnostics"));
		expect(output).toContain("[Boundary Warning]");
		expect(output).toContain("Passive diagnostics only");
		expect(output).toContain("Passive diagnostics only");
	});

	test("cold transition triggers audible alarm and aborts when configured", async () => {
		const origSound = process.env.OMP_CACHE_ALARM_SOUND;
		const origAbort = process.env.OMP_CACHE_ALARM_ABORT;
		let aborted = false;
		let bellEmitted = false;

		process.env.OMP_CACHE_ALARM_SOUND = "1";
		process.env.OMP_CACHE_ALARM_ABORT = "1";

		const origStderrWrite = process.stderr.write;
		(process.stderr.write as unknown) = (chunk: string) => {
			if (typeof chunk === "string" && chunk.includes("\x07")) {
				bellEmitted = true;
			}
			return true;
		};

		const fakeApi = new FakeExtensionAPI();
		fakeApi.on("message_end", () => {});
		cacheMissDiagnostics(fakeApi as any);

		const notifications: string[] = [];
		const payload = { messages: [{ role: "user", content: "Test prompt" }] };

		// Turn 1: Warm baseline
		await fakeApi.emitBeforeProviderRequest(payload);
		await fakeApi.emitAfterProviderResponse(200, "req-1");
		await fakeApi.emitMessageEnd(
			{ role: "assistant", usage: { cacheRead: 5000, cacheWrite: 0, input: 500, output: 100 } },
			notifications,
		);

		// Turn 2: Cold miss transition
		await fakeApi.emitBeforeProviderRequest(payload);
		await fakeApi.emitAfterProviderResponse(200, "req-2");

		// Attach abort handler to the fake context
		const fakeCtx = { abort: () => { aborted = true; } };
		const handlers = fakeApi.handlers.get("message_end") ?? [];
		for (const h of handlers) {
			await h({
				message: { role: "assistant", usage: { cacheRead: 0, cacheWrite: 5000, input: 500, output: 100 } },
			}, fakeCtx);
		}

		expect(bellEmitted).toBe(true);
		expect(aborted).toBe(true);

		// Restore
		process.stderr.write = origStderrWrite;
		if (origSound !== undefined) process.env.OMP_CACHE_ALARM_SOUND = origSound;
		else delete process.env.OMP_CACHE_ALARM_SOUND;
		if (origAbort !== undefined) process.env.OMP_CACHE_ALARM_ABORT = origAbort;
		else delete process.env.OMP_CACHE_ALARM_ABORT;
	});
});
