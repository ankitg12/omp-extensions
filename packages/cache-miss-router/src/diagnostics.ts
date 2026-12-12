import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	BoundedDiskLogger,
	checkColdTransition,
	compareFingerprints,
	createEphemeralSecret,
	type DiagnosticLogRecord,
	extractFingerprint,
	formatInferenceMessage,
	type InferredCause,
	type RequestFingerprint,
	resolveInferredCause,
	sanitizeRequestId,
	sanitizeStatusCode,
} from "./diagnostics-core";

export default function cacheMissDiagnostics(pi: ExtensionAPI): void {
	// Ephemeral random secret held in memory only, renewed per session lifecycle
	let secret = createEphemeralSecret();

	// Log path respecting OMP_CACHE_DIAGNOSTICS_DIR or PI_CODING_AGENT_DIR if configured
	const logDir =
		process.env.OMP_CACHE_DIAGNOSTICS_DIR ||
		(process.env.PI_CODING_AGENT_DIR
			? join(process.env.PI_CODING_AGENT_DIR, "diagnostics", "cache-diagnostics")
			: join(homedir(), ".omp", "logs", "cache-diagnostics"));
	const logPath = join(logDir, `cache-diagnostics-${process.pid}.jsonl`);
	const logger = new BoundedDiskLogger(logPath, 500, 256 * 1024);

	let recentCompaction: { action?: string; reason?: string; aborted?: boolean } | undefined = undefined;
	// Session-local tracking state
	let lastCompletedCacheRead: number | undefined = undefined;
	let consecutiveColdCount = 0;
	let lastRequestFingerprint: RequestFingerprint | undefined = undefined;
	let compactBoundaryObserved = false;

	interface TurnRequestObservation {
		fingerprint: RequestFingerprint;
	}

	interface TurnResponseObservation {
		statusCode: number | null;
		requestId: string | null;
	}

	let turnRequests: TurnRequestObservation[] = [];
	let turnResponses: TurnResponseObservation[] = [];

	const stats = {
		totalRequests: 0,
		totalAssistantTurns: 0,
		coldTransitions: 0,
		warmHits: 0,
		partialHits: 0,
		causes: {
			system_mutated: 0,
			tools_changed: 0,
			history_rewritten: 0,
			history_truncated: 0,
			compaction_reset: 0,
			compaction_shake: 0,
			cache_key_changed: 0,
			controls_changed: 0,
			uncertain: 0,
			unresolved: 0,
		} as Record<InferredCause, number>,
	};

	function resetSessionState(renewSecret = false): void {
		if (renewSecret) {
			secret = createEphemeralSecret();
		}
		lastCompletedCacheRead = undefined;
		consecutiveColdCount = 0;
		lastRequestFingerprint = undefined;
		compactBoundaryObserved = false;
		turnRequests = [];
		recentCompaction = undefined;
		turnResponses = [];
	}

	// Observe outgoing provider payload before transmission
	pi.on("before_provider_request", async (event, ctx) => {
		stats.totalRequests++;
		const modelMeta = ctx?.model;
		const fingerprint = extractFingerprint(secret, event.payload, modelMeta);
		turnRequests.push({ fingerprint });

		// Passive diagnostic: return undefined so payload is never altered
		return undefined;
	});

	// Observe incoming provider response metadata
	pi.on("after_provider_response", async event => {
		turnResponses.push({
			statusCode: sanitizeStatusCode(event.status),
			requestId: sanitizeRequestId(event.requestId),
		});
	});

	// Evaluate cache outcomes upon assistant turn completion
	pi.on("message_end", async (event, ctx) => {
		const message = event.message as
			| { role?: string; usage?: { cacheRead?: number; cacheWrite?: number; input?: number; output?: number } }
			| undefined;

		// Non-assistant messages (user, toolResult) MUST NOT clear pending requests or touch baseline
		if (!message || message.role !== "assistant") {
			return;
		}

		// Missing usage: cannot evaluate cache; do not reset warm baseline or declare cold miss
		if (!message.usage) {
			return;
		}

		const cacheRead = message.usage.cacheRead ?? 0;
		const cacheWrite = message.usage.cacheWrite ?? 0;
		const input = message.usage.input ?? 0;
		const output = message.usage.output ?? 0;

		// Synthetic assistant or unpopulated turns with all-zero tokens: do not erase warm baseline
		if (cacheRead === 0 && cacheWrite === 0 && input === 0 && output === 0) {
			return;
		}

		stats.totalAssistantTurns++;

		const isAmbiguous = turnRequests.length !== 1 || turnResponses.length !== 1;
		const isRetryOrMulti = turnRequests.length > 1;
		const currentReq = turnRequests[0];
		const currentResp = turnResponses[0];

		const comp =
			currentReq && lastRequestFingerprint
				? compareFingerprints(lastRequestFingerprint, currentReq.fingerprint)
				: undefined;

		const transition = checkColdTransition(
			lastCompletedCacheRead,
			{ cacheRead, cacheWrite, input },
			consecutiveColdCount,
		);

		let diagnostic = "ok";

		if (transition.isColdMiss) {
			stats.coldTransitions++;
			consecutiveColdCount++;

			const cause = resolveInferredCause(comp, {
				isAmbiguous,
				isRetryOrMulti,
				hasUsage: true,
				compactBoundaryObserved,
				recentCompaction,
			});
			diagnostic = cause;
			stats.causes[cause] = (stats.causes[cause] ?? 0) + 1;

			// In-session notification via ctx.ui.notify only
			if (ctx?.ui?.notify) {
				const notification = formatInferenceMessage(cause, cacheWrite + input, recentCompaction);
				ctx.ui.notify(notification, "warning");
			}

			// Audible alarm & optional turn abort (note: message_end runs after response is received)
			if (process.env.OMP_CACHE_ALARM_SOUND !== "0") {
				try {
					if (process.stderr && typeof process.stderr.write === "function") {
						process.stderr.write("\x07\x07\x07");
					}
					if (process.platform === "win32") {
						const { spawn } = require("node:child_process");
						spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "[Console]::Beep(1200, 350)"], {
							stdio: "ignore",
							windowsHide: true,
							detached: true,
						}).unref();
					}
				} catch {
					// Non-fatal if audio process cannot spawn
				}
			}
			if (
				process.env.OMP_CACHE_ALARM_ABORT === "1" &&
				ctx &&
				typeof (ctx as { abort?: unknown }).abort === "function"
			) {
				((ctx as { abort: () => void }).abort)();
			}
		} else {
			if (cacheRead >= 2048) {
				stats.warmHits++;
				consecutiveColdCount = 0;
				diagnostic = "warm_hit";
			} else if (cacheRead > 0) {
				stats.partialHits++;
				consecutiveColdCount = 0;
				diagnostic = "partial_hit";
			} else {
				if (lastCompletedCacheRead === undefined) {
					diagnostic = "initial_warmup";
				} else {
					consecutiveColdCount++;
					diagnostic = "cold_consecutive";
				}
			}
		}

		// Log privacy-safe fixed record to disk
		const record: DiagnosticLogRecord = {
			timestamp: Date.now(),
			pid: process.pid,
			requestId: currentResp?.requestId ?? null,
			statusCode: currentResp?.statusCode ?? null,
			modelHmac: currentReq?.fingerprint.modelHmac ?? null,
			providerHmac: currentReq?.fingerprint.providerHmac ?? null,
			systemHmac: currentReq?.fingerprint.systemHmac ?? null,
			toolsHmac: currentReq?.fingerprint.toolsHmac ?? null,
			prefixHmac: currentReq?.fingerprint.prefixHmac ?? null,
			cacheIdentityHmac: currentReq?.fingerprint.cacheIdentityHmac ?? null,
			controlsHmac: currentReq?.fingerprint.controlsHmac ?? null,
			toolCount: currentReq?.fingerprint.toolCount ?? 0,
			messageCount: currentReq?.fingerprint.messageCount ?? 0,
			cacheRead,
			cacheWrite,
			inputTokens: input,
			outputTokens: output,
			coldTransition: transition.isColdMiss,
			diagnostic,
		};
		logger.append(record);

		// Advance state
		lastCompletedCacheRead = cacheRead;
		// Ambiguous or multi-request turns must NOT become trusted baseline
		if (currentReq && !isAmbiguous && !isRetryOrMulti && !currentReq.fingerprint.isOpaque) {
			lastRequestFingerprint = currentReq.fingerprint;
		} else {
			lastRequestFingerprint = undefined;
		}

		turnRequests = [];
		turnResponses = [];
		compactBoundaryObserved = false;
		recentCompaction = undefined;
	});
	// Auto compaction lifecycle observers
	pi.on("auto_compaction_start", (event: { action?: string; reason?: string }) => {
		const safeReason =
			typeof event.reason === "string" &&
			["threshold", "idle", "manual", "token_limit", "context_window"].includes(event.reason)
				? event.reason
				: undefined;
		recentCompaction = { action: event.action, reason: safeReason, aborted: true };
	});
	pi.on("auto_compaction_end", event => {
		if (!recentCompaction || recentCompaction.action !== event.action) return;
		// OMP intentionally sends result: undefined for a successful shake.
		// Its explicit skipped:false flag, not a CompactionResult, proves work ran.
		recentCompaction.aborted =
			event.aborted !== false || event.skipped === true || Boolean(event.errorMessage) ||
			(event.action === "shake" ? event.skipped !== false : event.result === undefined);
	});
	// Manual compaction preserves warm baseline but flags boundary for next turn
	pi.on("session_compact", () => {
		compactBoundaryObserved = true;
	});

	// Reset state and renew secret on true session boundaries
	pi.on("session_start", () => resetSessionState(true));
	pi.on("session_switch", () => resetSessionState(true));
	pi.on("session_branch", () => resetSessionState(true));
	pi.on("session_tree", () => resetSessionState(true));

	// Status command displaying telemetry and read-only boundary warning
	pi.registerCommand("cache-diagnostics", {
		description: "Display prompt-cache miss diagnostics telemetry and boundary status",
		handler: async (_args, ctx) => {
			const causeLines = Object.entries(stats.causes)
				.filter(([, count]) => count > 0)
				.map(([cause, count]) => `  - ${cause}: ${count}`)
				.join("\n");

			const report = [
				"Prompt Cache Diagnostics (Passive Mode)",
				`Log File: ${logger.getFilePath()}`,
				`Requests observed: ${stats.totalRequests}`,
				`Assistant turns: ${stats.totalAssistantTurns}`,
				`Warm hits (>=2048): ${stats.warmHits}`,
				`Partial hits: ${stats.partialHits}`,
				`Cold transitions: ${stats.coldTransitions}`,
				causeLines ? `Inferred causes:\n${causeLines}` : "Inferred causes: none recorded yet",
				"",
				"[Boundary Warning] Passive diagnostics only. Payloads are strictly read-only and never modified. Fingerprints use ephemeral random in-memory HMAC keys; raw prompts, headers, URLs, and tool names are never recorded. Upstream model routing and server-side cache evictions occur beyond extension visibility.",
			].join("\n");

			if (ctx?.ui?.notify) {
				ctx.ui.notify(report, "info");
			}
		},
	});
}
