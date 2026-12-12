import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	accuracy,
	chooseNext,
	DEFAULT_TTL_MS,
	type GradedRecord,
	hashSystemPrompt,
	type ModelState,
	predict,
	ttlForModel,
	type Verdict,
} from "./predict";

export interface ExtensionConfig {
	mode: "shadow" | "active";
	ring: string[];
	minPromptTokens: number;
	cooldownMs: number;
	logPath: string;
}

const DEFAULT_LOG_PATH = join(homedir(), ".omp", "logs", "cache-miss-router.jsonl");

export default function cacheMissRouter(pi: ExtensionAPI): void {
	const logPath = DEFAULT_LOG_PATH;
	try {
		mkdirSync(dirname(logPath), { recursive: true });
	} catch {
		// ignore
	}

	// Session-local state
	const perModelState = new Map<string, ModelState>();
	let lastRotatedAt = 0;
	let userExplicitlySetModel = false;
	let pendingVerdict: { modelId: string; sysHash: string; verdict: Verdict } | undefined;
	const gradedHistory: GradedRecord[] = [];

	const config: ExtensionConfig = {
		mode: "shadow",
		ring: [],
		minPromptTokens: 15_000,
		cooldownMs: 600_000,
		logPath,
	};

	function logJSONL(data: Record<string, unknown>): void {
		try {
			appendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), ...data })}\n`, "utf8");
		} catch {
			// Best effort logging
		}
	}

	pi.on("before_agent_start", async (event, ctx) => {
		const currentModel = ctx.model;
		if (!currentModel) return;

		const now = Date.now();
		const currentModelId = currentModel.id;
		const sysHash = hashSystemPrompt(event.systemPrompt ?? []);
		const ttl = ttlForModel(currentModelId, DEFAULT_TTL_MS);
		const state = perModelState.get(currentModelId);

		const verdict = predict(state, now, sysHash, ttl);
		pendingVerdict = { modelId: currentModelId, sysHash, verdict };

		if (config.mode === "shadow") {
			if (verdict.miss && verdict.reason !== "warm") {
				logJSONL({
					event: "predict",
					mode: "shadow",
					model: currentModelId,
					reason: verdict.reason,
					detail: verdict.detail,
					confidence: verdict.confidence,
				});
			}
			return;
		}

		if (userExplicitlySetModel) return;
		if (config.ring.length < 2) return;
		if (now - lastRotatedAt < config.cooldownMs) return;
		if (!verdict.miss) return;
		if (verdict.reason === "cold") return;

		const availableModels = (await ctx.models.list()).map((m) => m.id);
		const nextModelId = chooseNext(currentModelId, config.ring, availableModels);
		if (!nextModelId) return;

		const targetModel = await ctx.models.resolve(nextModelId);
		if (!targetModel) return;

		await pi.setModel(targetModel);
		lastRotatedAt = now;
		pendingVerdict.modelId = targetModel.id;
		ctx.ui.notify(`[CacheMissRouter] Predicted miss (${verdict.reason}). Rotated ${currentModelId} -> ${nextModelId}`);

		logJSONL({
			event: "rotate",
			from: currentModelId,
			to: nextModelId,
			reason: verdict.reason,
			detail: verdict.detail,
		});
	});

	pi.on("message_end", (event) => {
		const msg = event.message;
		if (msg.role !== "assistant") return;

		const usage = msg.usage as {
			input?: number;
			output?: number;
			cacheRead?: number;
			cacheWrite?: number;
			promptTokens?: number;
		} | undefined;

		const cacheRead = usage?.cacheRead ?? 0;
		const actualMiss = cacheRead === 0;
		const currentModelId = pendingVerdict?.modelId ?? "unknown";
		const sysHash = pendingVerdict?.sysHash ?? "";

		perModelState.set(currentModelId, {
			lastRequestAt: Date.now(),
			systemPromptHash: sysHash,
			lastCacheRead: cacheRead,
			invalidated: false,
		});

		if (pendingVerdict) {
			const record: GradedRecord = {
				predictedMiss: pendingVerdict.verdict.miss,
				actualMiss,
			};
			gradedHistory.push(record);

			logJSONL({
				event: "outcome",
				model: currentModelId,
				predictedMiss: pendingVerdict.verdict.miss,
				actualMiss,
				reason: pendingVerdict.verdict.reason,
				cacheReadTokens: cacheRead,
				inputTokens: usage?.input ?? 0,
			});

			pendingVerdict = undefined;
		}
	});

	pi.on("session_compact", () => {
		for (const state of perModelState.values()) {
			state.invalidated = true;
		}
	});

	pi.on("session_branch", () => {
		for (const state of perModelState.values()) {
			state.invalidated = true;
		}
	});

	pi.on("session_tree", () => {
		for (const state of perModelState.values()) {
			state.invalidated = true;
		}
	});

	pi.on("session_switch", () => {
		for (const state of perModelState.values()) {
			state.invalidated = true;
		}
	});

	pi.registerCommand("cache-miss-router", {
		description: "Display Cache Miss Router accuracy and telemetry stats",
		async execute(_args, ctx) {
			const stats = accuracy(gradedHistory);
			const lines = [
				"=== Cache Miss Router Telemetry ===",
				`Mode: ${config.mode}`,
				`Ring: ${config.ring.length > 0 ? config.ring.join(" -> ") : "(none configured)"}`,
				`Sample count (n): ${stats.n}`,
				`Miss Precision: ${(stats.precision * 100).toFixed(1)}% (true misses / predicted misses)`,
				`Miss Recall:    ${(stats.recall * 100).toFixed(1)}% (caught misses / actual misses)`,
				`Agreement:      ${(stats.agreement * 100).toFixed(1)}%`,
				`Log file:       ${logPath}`,
			];
			ctx.ui.notify(lines.join("\n"));
		},
	});
}
