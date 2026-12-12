import { createHmac, randomBytes } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * Ephemeral HMAC-SHA256 secret per session lifecycle. Never persisted to disk.
 */
export function createEphemeralSecret(): Buffer {
	return randomBytes(32);
}

/**
 * Keyed HMAC-SHA256 digest of input string.
 */
export function hmacHex(secret: Buffer, input: string): string {
	return createHmac("sha256", secret).update(input).digest("hex");
}

export interface CanonicalResult {
	str: string;
	isOpaque: boolean;
}

/**
 * Deterministic JSON stringifier with cycle, depth, and byte bounds.
 * Preserves array ordering, canonically sorts object keys.
 */
export function canonicalStringify(
	value: unknown,
	options: { maxDepth?: number; maxBytes?: number } = {},
): CanonicalResult {
	const maxDepth = options.maxDepth ?? 16;
	const maxBytes = options.maxBytes ?? 512 * 1024;
	const seen = new Set<unknown>();
	let totalBytes = 0;
	let isOpaque = false;

	function serialize(val: unknown, depth: number): string {
		if (isOpaque || depth > maxDepth || totalBytes > maxBytes) {
			isOpaque = true;
			return '""';
		}
		if (val === null || typeof val !== "object") {
			const s = JSON.stringify(val) ?? "null";
			totalBytes += s.length;
			return s;
		}
		if (seen.has(val)) {
			isOpaque = true;
			return '""';
		}
		seen.add(val);

		let result = "";
		if (Array.isArray(val)) {
			const items: string[] = [];
			for (const item of val) {
				items.push(serialize(item, depth + 1));
				if (isOpaque) break;
			}
			result = "[" + items.join(",") + "]";
		} else {
			const obj = val as Record<string, unknown>;
			const sortedKeys = Object.keys(obj).sort();
			const parts: string[] = [];
			for (const k of sortedKeys) {
				const v = obj[k];
				if (v !== undefined) {
					parts.push(JSON.stringify(k) + ":" + serialize(v, depth + 1));
					if (isOpaque) break;
				}
			}
			result = "{" + parts.join(",") + "}";
		}
		seen.delete(val);
		totalBytes += result.length;
		if (totalBytes > maxBytes) {
			isOpaque = true;
		}
		return result;
	}

	const res = serialize(value, 0);
	return { str: res, isOpaque };
}

export interface RequestFingerprint {
	isOpaque: boolean;
	systemHmac: string | null;
	toolsHmac: string | null;
	toolCount: number;
	messageCount: number;
	messageDigests: string[];
	prefixHmac: string | null;
	cacheIdentityHmac: string | null;
	controlsHmac: string | null;
	modelHmac: string | null;
	providerHmac: string | null;
}

export interface ModelMetadata {
	id?: string;
	provider?: string;
	reasoning?: unknown;
	[key: string]: unknown;
}

const EXCLUDED_CONTENT_KEYS = new Set([
	"system",
	"instructions",
	"systemInstruction",
	"tools",
	"functions",
	"messages",
	"contents",
	"input",
	"promptCacheKey",
	"prompt_cache_key",
	"cache_key",
	"cacheControl",
	"cache_control",
]);

/**
 * Extracts privacy-safe keyed HMAC fingerprints from a request payload.
 * Guards depth/bytes/cycles and captures full controls remainder.
 */
export function extractFingerprint(
	secret: Buffer,
	payload: unknown,
	modelMeta?: ModelMetadata,
): RequestFingerprint {
	if (payload === null || typeof payload !== "object" || Buffer.isBuffer(payload)) {
		return {
			isOpaque: true,
			systemHmac: null,
			toolsHmac: null,
			toolCount: 0,
			messageCount: 0,
			messageDigests: [],
			prefixHmac: null,
			cacheIdentityHmac: null,
			controlsHmac: null,
			modelHmac: null,
			providerHmac: null,
		};
	}

	let isOpaque = false;
	const raw = payload as Record<string, unknown>;

	// 1. System / Instructions
	let systemHmac: string | null = null;
	const rawSystem = raw.system ?? raw.instructions ?? raw.systemInstruction;
	if (rawSystem !== undefined && rawSystem !== null) {
		const { str, isOpaque: sysOpaque } = canonicalStringify(rawSystem);
		if (sysOpaque) isOpaque = true;
		systemHmac = hmacHex(secret, "sys:" + str);
	} else if (Array.isArray(raw.messages) && raw.messages.length > 0) {
		const first = raw.messages[0];
		if (
			first &&
			typeof first === "object" &&
			(first.role === "system" || first.role === "developer")
		) {
			const { str, isOpaque: firstOpaque } = canonicalStringify(first);
			if (firstOpaque) isOpaque = true;
			systemHmac = hmacHex(secret, "sys:" + str);
		}
	}

	// 2. Ordered Tools
	let toolsHmac: string | null = null;
	let toolCount = 0;
	const rawTools = raw.tools ?? raw.functions;
	if (Array.isArray(rawTools)) {
		toolCount = rawTools.length;
		const toolStrs: string[] = [];
		for (const t of rawTools) {
			const { str, isOpaque: tOpaque } = canonicalStringify(t);
			if (tOpaque) isOpaque = true;
			toolStrs.push(str);
		}
		toolsHmac = hmacHex(secret, "tools:" + toolStrs.join(";"));
	}

	// 3. Ordered Message / Input Prefixes
	const rawMessages = raw.messages ?? raw.contents ?? raw.input;
	const messageDigests: string[] = [];
	let messageCount = 0;
	let prefixHmac: string | null = null;

	if (Array.isArray(rawMessages)) {
		messageCount = rawMessages.length;
		if (messageCount > 512) {
			// Bounded observation: histories beyond 512 messages marked opaque
			isOpaque = true;
		} else {
			for (let i = 0; i < messageCount; i++) {
				const { str, isOpaque: mOpaque } = canonicalStringify(rawMessages[i]);
				if (mOpaque) {
					isOpaque = true;
					break;
				}
				messageDigests.push(hmacHex(secret, `msg:${i}:${str}`));
			}
			if (!isOpaque && messageDigests.length > 0) {
				prefixHmac = hmacHex(secret, "prefix:" + messageDigests.join(","));
			}
		}
	} else if (rawMessages !== undefined && rawMessages !== null) {
		messageCount = 1;
		const { str, isOpaque: inputOpaque } = canonicalStringify(rawMessages);
		if (inputOpaque) isOpaque = true;
		const digest = hmacHex(secret, "raw_input:" + str);
		messageDigests.push(digest);
		prefixHmac = digest;
	}

	// 4. Cache Identity
	let cacheIdentityHmac: string | null = null;
	const cacheId =
		raw.promptCacheKey ??
		raw.prompt_cache_key ??
		raw.cache_key ??
		raw.cacheControl ??
		raw.cache_control;
	if (cacheId !== undefined && cacheId !== null) {
		const { str, isOpaque: idOpaque } = canonicalStringify(cacheId);
		if (idOpaque) isOpaque = true;
		cacheIdentityHmac = hmacHex(secret, "cache_id:" + str);
	}

	// 5. Remainder Controls (all non-history, non-tools payload fields + model controls)
	const remainder: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		if (!EXCLUDED_CONTENT_KEYS.has(k) && v !== undefined) {
			remainder[k] = v;
		}
	}
	if (modelMeta) {
		if (modelMeta.id !== undefined && remainder.model === undefined) remainder.model = modelMeta.id;
		if (modelMeta.provider !== undefined && remainder.provider === undefined) remainder.provider = modelMeta.provider;
		if (modelMeta.reasoning !== undefined && remainder.reasoning === undefined) remainder.reasoning = modelMeta.reasoning;
	}

	const { str: remainderStr, isOpaque: remOpaque } = canonicalStringify(remainder);
	if (remOpaque) isOpaque = true;
	const controlsHmac =
		Object.keys(remainder).length > 0 ? hmacHex(secret, "ctrl:" + remainderStr) : null;

	const rawModel = typeof remainder.model === "string" ? remainder.model : modelMeta?.id;
	const rawProvider = typeof remainder.provider === "string" ? remainder.provider : modelMeta?.provider;
	const modelHmac = rawModel ? hmacHex(secret, "model:" + rawModel) : null;
	const providerHmac = rawProvider ? hmacHex(secret, "provider:" + rawProvider) : null;

	return {
		isOpaque,
		systemHmac,
		toolsHmac,
		toolCount,
		messageCount,
		messageDigests,
		prefixHmac,
		cacheIdentityHmac,
		controlsHmac,
		modelHmac,
		providerHmac,
	};
}

export type PrefixDiff =
	| "identical"
	| "append_only"
	| "history_rewrite"
	| "history_removal"
	| "opaque";

export interface FingerprintComparison {
	prefixDiff: PrefixDiff;
	systemChanged: boolean;
	toolsChanged: boolean;
	cacheIdentityChanged: boolean;
	controlsChanged: boolean;
	isOpaque: boolean;
}

/**
 * Compares two consecutive request fingerprints.
 * Appending messages to existing prefix is classified strictly as append_only.
 */
export function compareFingerprints(
	prev: RequestFingerprint | undefined,
	curr: RequestFingerprint,
): FingerprintComparison {
	if (!prev || prev.isOpaque || curr.isOpaque) {
		return {
			prefixDiff: "opaque",
			systemChanged: false,
			toolsChanged: false,
			cacheIdentityChanged: false,
			controlsChanged: false,
			isOpaque: true,
		};
	}

	const systemChanged = prev.systemHmac !== curr.systemHmac;
	const toolsChanged = prev.toolsHmac !== curr.toolsHmac;
	const cacheIdentityChanged = prev.cacheIdentityHmac !== curr.cacheIdentityHmac;
	const controlsChanged = prev.controlsHmac !== curr.controlsHmac;

	let prefixDiff: PrefixDiff = "identical";

	if (prev.messageCount === 0 && curr.messageCount === 0) {
		prefixDiff = "identical";
	} else if (curr.messageCount >= prev.messageCount) {
		let prefixMatches = true;
		for (let i = 0; i < prev.messageDigests.length; i++) {
			if (prev.messageDigests[i] !== curr.messageDigests[i]) {
				prefixMatches = false;
				break;
			}
		}
		if (prefixMatches) {
			prefixDiff = curr.messageCount === prev.messageCount ? "identical" : "append_only";
		} else {
			prefixDiff = "history_rewrite";
		}
	} else {
		let prefixMatches = true;
		for (let i = 0; i < curr.messageDigests.length; i++) {
			if (prev.messageDigests[i] !== curr.messageDigests[i]) {
				prefixMatches = false;
				break;
			}
		}
		prefixDiff = prefixMatches ? "history_removal" : "history_rewrite";
	}

	return {
		prefixDiff,
		systemChanged,
		toolsChanged,
		cacheIdentityChanged,
		controlsChanged,
		isOpaque: false,
	};
}

export type InferredCause =
	| "system_mutated"
	| "tools_changed"
	| "history_rewritten"
	| "history_truncated"
	| "compaction_reset"
	| "compaction_shake"
	| "cache_key_changed"
	| "controls_changed"
	| "uncertain"
	| "unresolved";

export interface AssociationState {
	isAmbiguous: boolean;
	isRetryOrMulti: boolean;
	hasUsage: boolean;
	compactBoundaryObserved?: boolean;
	recentCompaction?: { action?: string; reason?: string; aborted?: boolean };
}

/**
 * Determines inferred cause based on observed differences.
 * If prefix is intact/append-only and no mutation observed: returns 'unresolved' (never asserts eviction).
 */
export function resolveInferredCause(
	comp: FingerprintComparison | undefined,
	association: AssociationState,
): InferredCause {
	if (!association.hasUsage || association.isAmbiguous || association.isRetryOrMulti) {
		return "uncertain";
	}
	if (!comp || comp.isOpaque) {
		return "uncertain";
	}
	if (association.recentCompaction && !association.recentCompaction.aborted) {
		if (association.recentCompaction.action === "shake") {
			return "compaction_shake";
		}
		return "compaction_reset";
	}
	if (association.compactBoundaryObserved) return "compaction_reset";
	if (comp.systemChanged) return "system_mutated";
	if (comp.toolsChanged) return "tools_changed";
	if (comp.prefixDiff === "history_rewrite") return "history_rewritten";
	if (comp.prefixDiff === "history_removal") return "history_truncated";
	if (comp.cacheIdentityChanged) return "cache_key_changed";
	if (comp.controlsChanged) return "controls_changed";

	return "unresolved";
}

/**
 * Formats user notification with [INFERENCE] label and conservative terminology.
 */
export function formatInferenceMessage(
	cause: InferredCause,
	tokenCount?: number,
	compactionDetail?: { action?: string; reason?: string },
): string {
	const tokenStr = tokenCount !== undefined && tokenCount > 0 ? ` (${tokenCount} tokens)` : "";
	switch (cause) {
		case "system_mutated":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: system prompt modified`;
		case "tools_changed":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: tool definitions changed or reordered`;
		case "history_rewritten":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: conversation history rewritten`;
		case "history_truncated":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: conversation history truncated or pruned`;
		case "compaction_reset":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: context compaction boundary reset prefix`;
		case "compaction_shake": {
			const reasonStr = compactionDetail?.reason ? ` (trigger: ${compactionDetail.reason})` : "";
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: history shake maintenance rewrote context${reasonStr}`;
		}
		case "cache_key_changed":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: prompt cache key or marker changed`;
		case "controls_changed":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: model, reasoning, or request controls changed`;
		case "uncertain":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: uncertain (multiple requests, retry, opaque payload, or ambiguous association in turn)`;
		case "unresolved":
			return `Prompt cache cold miss detected${tokenStr}. [INFERENCE] possible cause: unresolved (prefix unchanged; possible provider TTL expiry or server-side eviction; never assert eviction)`;
	}
}

export interface ColdTransitionCheck {
	isColdMiss: boolean;
	reason?:
		| "not_previously_warm"
		| "has_cache_read"
		| "no_cache_write"
		| "insufficient_tokens"
		| "consecutive_repeat";
}

/**
 * Evaluates cold transition mirroring OMP 18.1.13:
 * previous cacheRead >= 2048, current cacheRead == 0, current cacheWrite > 0, current cacheWrite + input >= 2048.
 * Rejects initial miss, consecutive repeat, and partial hits.
 */
export function checkColdTransition(
	prevCacheRead: number | undefined,
	currentUsage: { cacheRead: number; cacheWrite: number; input: number },
	consecutiveColdCount: number,
): ColdTransitionCheck {
	const { cacheRead, cacheWrite, input } = currentUsage;

	if (prevCacheRead === undefined || prevCacheRead < 2048) {
		return { isColdMiss: false, reason: "not_previously_warm" };
	}
	if (cacheRead !== 0) {
		return { isColdMiss: false, reason: "has_cache_read" };
	}
	if (cacheWrite <= 0) {
		return { isColdMiss: false, reason: "no_cache_write" };
	}
	if (cacheWrite + input < 2048) {
		return { isColdMiss: false, reason: "insufficient_tokens" };
	}
	if (consecutiveColdCount > 0) {
		return { isColdMiss: false, reason: "consecutive_repeat" };
	}

	return { isColdMiss: true };
}

// Strict allowlist regexes for safe response metadata
const REQUEST_ID_REGEX = /^[a-zA-Z0-9_\-.]{1,128}$/;

export function sanitizeRequestId(id: unknown): string | null {
	if (typeof id === "string" && REQUEST_ID_REGEX.test(id)) {
		return id;
	}
	return null;
}

export function sanitizeStatusCode(status: unknown): number | null {
	if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) {
		return status;
	}
	return null;
}

export interface DiagnosticLogRecord {
	timestamp: number;
	pid: number;
	requestId: string | null;
	statusCode: number | null;
	modelHmac: string | null;
	providerHmac: string | null;
	systemHmac: string | null;
	toolsHmac: string | null;
	prefixHmac: string | null;
	cacheIdentityHmac: string | null;
	controlsHmac: string | null;
	toolCount: number;
	messageCount: number;
	cacheRead: number;
	cacheWrite: number;
	inputTokens: number;
	outputTokens: number;
	coldTransition: boolean;
	diagnostic: string;
}

/**
 * Bounded disk logger enforcing both record counts and byte bounds.
 * Error warning uses fixed text without exposing filesystem error details.
 */
export class BoundedDiskLogger {
	private readonly filePath: string;
	private readonly maxRecords: number;
	private readonly maxBytes: number;
	private writeQueue: Promise<void> = Promise.resolve();
	private hasWarnedFailure = false;
	private onWarning?: (warning: string) => void;

	constructor(
		filePath: string,
		maxRecords = 500,
		maxBytes = 256 * 1024,
		onWarning?: (warning: string) => void,
	) {
		this.filePath = filePath;
		this.maxRecords = maxRecords;
		this.maxBytes = maxBytes;
		this.onWarning = onWarning;
		try {
			mkdirSync(dirname(this.filePath), { recursive: true });
		} catch {
			// ignore directory creation errors
		}
	}

	public getFilePath(): string {
		return this.filePath;
	}

	public append(record: DiagnosticLogRecord): void {
		this.writeQueue = this.writeQueue
			.then(() => {
				const line = JSON.stringify(record) + "\n";
				try {
					appendFileSync(this.filePath, line, "utf8");
					this.pruneIfNeeded();
				} catch {
					this.handleError();
				}
			})
			.catch(() => {
				this.handleError();
			});
	}

	public async flush(): Promise<void> {
		await this.writeQueue;
	}

	private pruneIfNeeded(): void {
		try {
			if (!existsSync(this.filePath)) return;
			const stats = statSync(this.filePath);
			if (stats.size <= this.maxBytes) return;

			const content = readFileSync(this.filePath, "utf8");
			let lines = content.split("\n").filter(l => l.trim().length > 0);
			if (lines.length > this.maxRecords) {
				lines = lines.slice(-this.maxRecords);
			}

			let newContent = lines.length > 0 ? lines.join("\n") + "\n" : "";
			while (lines.length > 0 && Buffer.byteLength(newContent, "utf8") > this.maxBytes) {
				lines.shift();
				newContent = lines.length > 0 ? lines.join("\n") + "\n" : "";
			}

			writeFileSync(this.filePath, newContent, "utf8");
		} catch {
			this.handleError();
		}
	}

	private handleError(): void {
		if (!this.hasWarnedFailure) {
			this.hasWarnedFailure = true;
			const msg = "Cache diagnostics logger write failure (disk I/O error)";
			if (this.onWarning) {
				this.onWarning(msg);
			} else {
				console.warn(msg);
			}
		}
	}
}
