import { describe, expect, test } from "bun:test";
import {
	accuracy,
	chooseNext,
	DEFAULT_TTL_MS,
	hashSystemPrompt,
	hashWirePrefix,
	type ModelState,
	predict,
	ttlForModel,
} from "../src/predict";

describe("ttlForModel lookup", () => {
	test("matches substring for known families", () => {
		expect(ttlForModel("anthropic/claude-opus")).toBe(300_000);
		expect(ttlForModel("openai/gpt-5")).toBe(600_000);
		expect(ttlForModel("google/gemini-2.5-flash")).toBe(300_000);
		expect(ttlForModel("deepseek/deepseek-r1")).toBe(300_000);

	});

	test("falls back to 300s for unknown models", () => {
		expect(ttlForModel("custom/foo-bar")).toBe(300_000);
	});
});

describe("hashSystemPrompt stability", () => {
	test("produces deterministic hash", () => {
		const h1 = hashSystemPrompt(["sys A", "sys B"]);
		const h2 = hashSystemPrompt(["sys A", "sys B"]);
		expect(h1).toBe(h2);
	});

	test("detects order changes", () => {
		expect(hashSystemPrompt(["A", "B"])).not.toBe(hashSystemPrompt(["B", "A"]));
	});

	test("delimiter prevents concatenation collision", () => {
		expect(hashSystemPrompt(["ab"])).not.toBe(hashSystemPrompt(["a", "b"]));
	});
});

describe("hashWirePrefix stability", () => {
	test("excludes trailing holdout turns", () => {
		const base = { system: "you are jeeves", tools: [{ name: "read" }, { name: "write" }] };
		const p1 = { ...base, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "turn 2" }] };
		const p2 = { ...base, messages: [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }, { role: "user", content: "turn 2 modified" }] };
		// With holdout=1, last turn change does not affect the prefix hash
		expect(hashWirePrefix(p1, 1)).toBe(hashWirePrefix(p2, 1));
		// With holdout=0, it does
		expect(hashWirePrefix(p1, 0)).not.toBe(hashWirePrefix(p2, 0));
	});

	test("sorts tool names for stable hashing", () => {
		const p1 = { tools: [{ name: "write" }, { name: "read" }] };
		const p2 = { tools: [{ name: "read" }, { name: "write" }] };
		expect(hashWirePrefix(p1, 0)).toBe(hashWirePrefix(p2, 0));
	});
});

describe("predict() verdict", () => {
	const now = 1_000_000;
	const sysHash = hashSystemPrompt(["standard prompt"]);

	test("unseen model -> cold miss", () => {
		const v = predict(undefined, now, sysHash, 300_000);
		expect(v.miss).toBe(true);
		expect(v.reason).toBe("cold");
		expect(v.confidence).toBeGreaterThan(0.9);
	});

	test("invalidated flag -> miss:invalidated", () => {
		const state: ModelState = {
			lastRequestAt: now - 60_000,
			systemPromptHash: sysHash,
			lastCacheRead: 45_000,
			invalidated: true,
		};
		const v = predict(state, now, sysHash, 300_000);
		expect(v.miss).toBe(true);
		expect(v.reason).toBe("invalidated");
	});

	test("idle past TTL -> miss:ttl", () => {
		const state: ModelState = {
			lastRequestAt: now - 301_000, // 301s ago, TTL 300s
			systemPromptHash: sysHash,
			lastCacheRead: 45_000,
			invalidated: false,
		};
		const v = predict(state, now, sysHash, 300_000);
		expect(v.miss).toBe(true);
		expect(v.reason).toBe("ttl");
	});

	test("system prompt changed -> miss:system-prompt", () => {
		const state: ModelState = {
			lastRequestAt: now - 60_000,
			systemPromptHash: "older-hash",
			lastCacheRead: 45_000,
			invalidated: false,
		};
		const v = predict(state, now, sysHash, 300_000);
		expect(v.miss).toBe(true);
		expect(v.reason).toBe("system-prompt");
	});

	test("fresh request with unchanged prefix -> warm hit", () => {
		const state: ModelState = {
			lastRequestAt: now - 60_000, // 60s ago
			systemPromptHash: sysHash,
			lastCacheRead: 45_000,
			invalidated: false,
		};
		const v = predict(state, now, sysHash, 300_000);
		expect(v.miss).toBe(false);
		expect(v.reason).toBe("warm");
	});
});

describe("chooseNext() ring cycling", () => {
	const ring = ["opus", "sonnet", "gemini-flash"];
	const available = ["opus", "sonnet", "sol", "gemini-flash"];

	test("advances to next ring model", () => {
		expect(chooseNext("opus", ring, available)).toBe("sonnet");
		expect(chooseNext("sonnet", ring, available)).toBe("gemini-flash");
	});

	test("wraps around to start", () => {
		expect(chooseNext("gemini-flash", ring, available)).toBe("opus");
	});

	test("skips unavailable ring members", () => {
		const limited = ["opus", "gemini-flash"]; // sonnet missing
		expect(chooseNext("opus", ring, limited)).toBe("gemini-flash");
	});

	test("returns undefined if current model is off-ring (respect user explicit choice)", () => {
		expect(chooseNext("sol", ring, available)).toBeUndefined();
		expect(chooseNext("terra", ring, available)).toBeUndefined();
	});

	test("returns undefined when usable ring has < 2 models", () => {
		expect(chooseNext("opus", ["opus"], ["opus"])).toBeUndefined();
		expect(chooseNext("opus", [], available)).toBeUndefined();
	});
});

describe("accuracy() metric calculation", () => {
	test("returns zeroes on empty input", () => {
		const a = accuracy([]);
		expect(a.n).toBe(0);
		expect(a.precision).toBe(0);
	});

	test("computes precision and recall correctly", () => {
		const records = [
			// 3 true misses predicted correctly (TP)
			{ predictedMiss: true, actualMiss: true },
			{ predictedMiss: true, actualMiss: true },
			{ predictedMiss: true, actualMiss: true },
			// 1 false alarm (FP: predicted miss, but provider hit)
			{ predictedMiss: true, actualMiss: false },
			// 1 surprise miss (FN: predicted warm, but provider missed)
			{ predictedMiss: false, actualMiss: true },
			// 5 true hits (TN)
			{ predictedMiss: false, actualMiss: false },
			{ predictedMiss: false, actualMiss: false },
			{ predictedMiss: false, actualMiss: false },
			{ predictedMiss: false, actualMiss: false },
			{ predictedMiss: false, actualMiss: false },
		];
		const a = accuracy(records);
		expect(a.n).toBe(10);
		expect(a.precision).toBeCloseTo(3 / 4, 2); // TP / (TP + FP) = 3 / 4 = 0.75
		expect(a.recall).toBeCloseTo(3 / 4, 2); // TP / (TP + FN) = 3 / 4 = 0.75
		expect(a.agreement).toBeCloseTo(8 / 10, 2); // (3 + 5) / 10 = 0.80
	});
});
