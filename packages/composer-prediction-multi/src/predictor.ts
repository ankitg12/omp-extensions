import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parsePredictionChoices, type SessionEntryLike } from "./helpers";

const DEFAULT_MAX_TAIL_MESSAGES = 6;
const DEFAULT_MAX_TAIL_CHARS = 6_000;
const DEFAULT_MAX_MSG_CHARS = 1_500;
const DEFAULT_MAX_COMPACTION_SUMMARY_CHARS = 2_500;
const DEFAULT_REQUEST_TIMEOUT_MS = 12_000;
const DEFAULT_NATIVE_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_RETRIES = 1;

export const NATIVE_MODEL_SPEC = "native";

export const NATIVE_PREDICTION_PROMPT = [
	"<composer-prediction>",
	"Predict the user's next message in this conversation. Reply with up to 4 different messages they might send next, one per line, most likely first, each exactly as the user would type it.",
	"- Write as the user: their voice, language, tone, and typical length, judged only from messages they typed themselves. Mirror how they phrase requests.",
	"- Follow up on the latest assistant reply: approve, redirect, ask for the next step, or report a result.",
	"- Make each line a different next step or intent, never a rewording of another line. Include only plausible ones; fewer lines is fine.",
	"- One message per line. No numbering, bullets, quotes, preamble, or markdown.",
	"- Keep each short; usually under 20 words.",
	'- The user is the person at the keyboard. Messages attributed to another agent, session, or tool are relayed, not theirs: `<irc>` blocks, and pasted notes headed with a sender (e.g. "Note from the build session: …", "From LEAD: …"). Never predict a relay or write in its sender\'s voice.',
	"- No confident guess: reply exactly NO_PREDICTION",
	"</composer-prediction>",
].join("\n");

export const SYSTEM_PROMPT = [
	"Predict 2 to 4 short, distinct next messages the USER at the keyboard will type next in this conversation.",
	"CRITICAL: You are NOT the assistant. NEVER answer the user's earlier question or explain how to do something.",
	"Write strictly as the user following up on the latest Assistant reply: approve, test, redirect, ask for the next step, or report a result.",
	"Match the user's terse voice and short length (usually under 18 words each).",
	"Make each line a different next intent, never a rewording of another line.",
	"Output ONLY the suggested user messages, one per line. No numbering, bullets, quotes, markdown, or preamble.",
	"If you have no confident guess, reply exactly: NO_PREDICTION",
].join("\n");

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high";

export interface ExtensionConfig {
	model?: string;
	reasoningEffort?: ReasoningEffort;
	maxOutputTokens?: number;
	maxTailMessages?: number;
	maxTailChars?: number;
	maxMsgChars?: number;
	maxCompactionSummaryChars?: number;
	requestTimeoutMs?: number;
	maxRetries?: number;
}

const VALID_REASONING_EFFORTS: Record<ReasoningEffort, true> = {
	none: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
};

export interface RegistryModelLike {
	readonly id: string;
	readonly provider: string;
	readonly api: string;
	readonly baseUrl?: string;
	readonly reasoning?: boolean;
	readonly headers?: Record<string, string>;
	readonly resolveHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
}

export interface ModelRegistryLike {
	getAvailable(): readonly RegistryModelLike[];
	getAll?(): readonly RegistryModelLike[];
	getApiKey(model: RegistryModelLike): Promise<string | undefined>;
	resolveModelHeaders?(model: RegistryModelLike, signal?: AbortSignal): Promise<Record<string, string> | undefined>;
	getProviderHeaders?(provider: string): Promise<Record<string, string> | undefined>;
}

export interface EphemeralTurnResultLike {
	readonly replyText: string;
	readonly assistantMessage?: {
		readonly model?: string;
		readonly provider?: string;
		readonly usage?: {
			readonly input?: number;
			readonly cacheRead?: number;
			readonly output?: number;
		};
	};
}

export type EphemeralTurnRunner = (options: {
	promptText: string;
	minimizeEffort?: boolean;
	purpose?: string;
	signal?: AbortSignal;
}) => Promise<EphemeralTurnResultLike>;

export interface PredictionResult {
	choices: string[];
	modelLabel: string;
	latencyMs?: number;
	cacheRead?: number;
}

export function isNativeModelSpec(spec: string | undefined): boolean {
	return spec?.trim().toLowerCase() === NATIVE_MODEL_SPEC;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
	return path.join(xdgConfigHome, "omp", "composer-prediction-multi.json");
}

export function defaultLogPath(env: NodeJS.ProcessEnv = process.env): string {
	const xdgStateHome = env.XDG_STATE_HOME?.trim() || path.join(os.homedir(), ".local", "state");
	return path.join(xdgStateHome, "omp", "composer-prediction-multi.log");
}

export function logDiagnostic(message: string, logPath = defaultLogPath()): void {
	try {
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`, "utf8");
	} catch {
		// Best-effort diagnostics; never block the extension.
	}
}

export function loadConfig(configPath = defaultConfigPath()): ExtensionConfig {
	try {
		const raw = fs.readFileSync(configPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (!parsed || typeof parsed !== "object") return {};
		const rec = parsed as Record<string, unknown>;
		const out: ExtensionConfig = {};
		if (typeof rec.model === "string" && rec.model.trim()) out.model = rec.model.trim();
		const effort = typeof rec.reasoningEffort === "string" ? rec.reasoningEffort.trim() : "";
		if (effort in VALID_REASONING_EFFORTS) {
			out.reasoningEffort = effort as ReasoningEffort;
		}
		const readPosInt = (key: string, min: number): number | undefined => {
			const v = rec[key];
			return typeof v === "number" && Number.isFinite(v) && v >= min ? Math.round(v) : undefined;
		};
		out.maxOutputTokens = readPosInt("maxOutputTokens", 32);
		out.maxTailMessages = readPosInt("maxTailMessages", 1);
		out.maxTailChars = readPosInt("maxTailChars", 200);
		out.maxMsgChars = readPosInt("maxMsgChars", 100);
		out.maxCompactionSummaryChars = readPosInt("maxCompactionSummaryChars", 200);
		out.requestTimeoutMs = readPosInt("requestTimeoutMs", 1_000);
		out.maxRetries = readPosInt("maxRetries", 0);
		for (const k of Object.keys(out) as (keyof ExtensionConfig)[]) {
			if (out[k] === undefined) delete out[k];
		}
		return out;
	} catch {
		// Absent or unreadable config defaults to built-in predictions.
	}
	return {};
}

export function saveConfig(config: ExtensionConfig, configPath = defaultConfigPath()): void {
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	const existing = loadConfig(configPath);
	const merged: ExtensionConfig = { ...existing };
	if ("model" in config) {
		if (config.model?.trim()) merged.model = config.model.trim();
		else delete merged.model;
	}
	if ("reasoningEffort" in config) {
		if (config.reasoningEffort) merged.reasoningEffort = config.reasoningEffort;
		else delete merged.reasoningEffort;
	}
	for (const key of [
		"maxOutputTokens",
		"maxTailMessages",
		"maxTailChars",
		"maxMsgChars",
		"maxCompactionSummaryChars",
		"requestTimeoutMs",
		"maxRetries",
	] as const) {
		if (key in config) {
			const v = config[key];
			const minVal = key === "maxRetries" ? 0 : 1;
			if (typeof v === "number" && Number.isFinite(v) && v >= minVal) merged[key] = Math.round(v);
			else delete merged[key];
		}
	}
	fs.writeFileSync(configPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
}

/** Resolve configured model spec (env var overrides saved config). */
export function getConfiguredModelSpec(configPath = defaultConfigPath()): string | undefined {
	const env = process.env.OMP_PREDICTION_MODEL?.trim();
	if (env) return env.toLowerCase() === "off" ? undefined : env;
	return loadConfig(configPath).model;
}

/** Match a user spec (`provider/id`, `id`, or unique substring) against available models. */
export function resolvePredictionModel(
	models: readonly RegistryModelLike[],
	spec: string,
): RegistryModelLike | undefined {
	const needle = spec.trim().toLowerCase();
	if (!needle) return undefined;
	return (
		models.find(m => `${m.provider}/${m.id}`.toLowerCase() === needle) ??
		models.find(m => m.id.toLowerCase() === needle) ??
		models.find(m => `${m.provider}/${m.id}`.toLowerCase().includes(needle))
	);
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		const rec = block as { type?: string; text?: string };
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push(rec.text.trim());
		}
	}
	return parts.join("\n").trim();
}

/** Build a compact tail of recent turns (and any latest compaction summary) for fast prediction. */
export function buildConversationTail(
	entries: readonly SessionEntryLike[],
	options?: Pick<ExtensionConfig, "maxTailMessages" | "maxTailChars" | "maxMsgChars" | "maxCompactionSummaryChars">,
): string {
	const maxTailMessages = options?.maxTailMessages ?? DEFAULT_MAX_TAIL_MESSAGES;
	const maxTailChars = options?.maxTailChars ?? DEFAULT_MAX_TAIL_CHARS;
	const maxMsgChars = options?.maxMsgChars ?? DEFAULT_MAX_MSG_CHARS;
	const maxCompactionChars = options?.maxCompactionSummaryChars ?? DEFAULT_MAX_COMPACTION_SUMMARY_CHARS;

	const turns: string[] = [];
	let compactionSummary: string | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "compaction" && !compactionSummary && typeof entry.summary === "string") {
			const trimmed = entry.summary.trim();
			if (trimmed) {
				compactionSummary =
					trimmed.length > maxCompactionChars ? `${trimmed.slice(0, maxCompactionChars)}…` : trimmed;
			}
			// Compaction marks the context boundary; keep messages collected after it.
			break;
		}
		if (turns.length >= maxTailMessages) continue;
		if (entry?.type !== "message") continue;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = extractMessageText(entry.message?.content);
		if (!text) continue;
		const clipped = text.length > maxMsgChars ? `${text.slice(0, maxMsgChars)}…` : text;
		turns.push(`${role === "user" ? "User" : "Assistant"}: ${clipped}`);
	}
	turns.reverse();
	if (compactionSummary) {
		turns.unshift(`Compacted session summary:\n${compactionSummary}`);
	}
	let joined = turns.join("\n\n");
	if (joined.length > maxTailChars) {
		joined = joined.slice(joined.length - maxTailChars);
	}
	return joined;
}

export interface PredictionHttpRequest {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly body: Record<string, unknown>;
}

/** Build provider-specific HTTP request for openai-responses, openai-completions, or anthropic-messages. */
export function buildPredictionRequest(
	model: RegistryModelLike,
	tail: string,
	resolvedHeaders: Record<string, string>,
	apiKey?: string,
	options?: Pick<ExtensionConfig, "reasoningEffort" | "maxOutputTokens">,
): PredictionHttpRequest | undefined {
	const base = model.baseUrl?.replace(/\/+$/, "");
	if (!base) return undefined;

	const maxTokens = options?.maxOutputTokens ?? 512;
	const reasoningEffort: ReasoningEffort = options?.reasoningEffort ?? "none";

	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...resolvedHeaders,
	};
	const lowerKeys = new Set(Object.keys(headers).map(k => k.toLowerCase()));
	const hasAuth =
		lowerKeys.has("authorization") ||
		lowerKeys.has("x-api-key") ||
		lowerKeys.has("ocp-apim-subscription-key") ||
		lowerKeys.has("api-key");

	const usableKey = apiKey && apiKey !== "none" ? apiKey : undefined;
	const userInput = `<conversation>\n${tail}\n</conversation>\n\nPredict 2 to 4 short messages the USER will type next (one per line, no numbering, no markdown):`;

	if (model.api === "anthropic-messages") {
		if (!hasAuth && usableKey) headers["x-api-key"] = usableKey;
		if (!lowerKeys.has("anthropic-version")) headers["anthropic-version"] = "2023-06-01";
		return {
			url: `${base}/v1/messages`,
			headers,
			body: {
				model: model.id,
				max_tokens: maxTokens,
				system: SYSTEM_PROMPT,
				messages: [{ role: "user", content: userInput }],
			},
		};
	}

	if (!hasAuth && usableKey) headers.Authorization = `Bearer ${usableKey}`;

	if (model.api === "openai-responses") {
		const body: Record<string, unknown> = {
			model: model.id,
			instructions: SYSTEM_PROMPT,
			input: userInput,
			max_output_tokens: maxTokens,
		};
		if (model.reasoning) {
			body.reasoning = { effort: reasoningEffort };
		}
		return {
			url: `${base}/responses`,
			headers,
			body,
		};
	}

	// Default: openai-completions
	return {
		url: `${base}/chat/completions`,
		headers,
		body: {
			model: model.id,
			max_tokens: maxTokens,
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: userInput },
			],
		},
	};
}

/** Extract reply text from openai-responses, openai-completions, or anthropic-messages JSON. */
export function extractReplyTextFromResponse(api: string, payload: unknown): string {
	if (!payload || typeof payload !== "object") return "";
	const obj = payload as Record<string, unknown>;

	if (api === "anthropic-messages") {
		const content = obj.content;
		if (!Array.isArray(content)) return "";
		return content
			.filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === "object"))
			.filter(b => b.type === "text" && typeof b.text === "string")
			.map(b => b.text!)
			.join("\n");
	}

	if (api === "openai-responses") {
		if (typeof obj.output_text === "string" && obj.output_text.trim()) return obj.output_text;
		const output = obj.output;
		if (!Array.isArray(output)) return "";
		const chunks: string[] = [];
		for (const item of output) {
			if (!item || typeof item !== "object" || !("content" in item) || !Array.isArray(item.content)) continue;
			for (const part of item.content) {
				if (!part || typeof part !== "object" || !("type" in part) || !("text" in part)) continue;
				if ((part.type === "output_text" || part.type === "text") && typeof part.text === "string") {
					chunks.push(part.text);
				}
			}
		}
		return chunks.join("\n");
	}

	const choices = obj.choices;
	if (!Array.isArray(choices) || choices.length === 0) return "";
	const first = choices[0];
	if (!first || typeof first !== "object" || !("message" in first)) return "";
	const msg = first.message;
	if (!msg || typeof msg !== "object" || !("content" in msg)) return "";
	return typeof msg.content === "string" ? msg.content : "";
}

/** Run a fast, low-cost prediction request against the configured model. */
export async function fetchFastPredictions(
	registry: ModelRegistryLike,
	spec: string,
	entries: readonly SessionEntryLike[],
	signal?: AbortSignal,
	onRetry?: (attempt: number) => void,
): Promise<PredictionResult | undefined> {
	const t0 = performance.now();
	const model =
		resolvePredictionModel(registry.getAvailable(), spec) ??
		(typeof registry.getAll === "function" ? resolvePredictionModel(registry.getAll(), spec) : undefined);
	if (!model) {
		logDiagnostic(`skip: model "${spec}" not found in registry`);
		return undefined;
	}

	const cfg = loadConfig();
	const tail = buildConversationTail(entries, cfg);
	if (!tail) {
		logDiagnostic(`skip: empty conversation tail (${entries.length} entries)`);
		return undefined;
	}

	const rawHeaders: Record<string, string> = {};
	const mergeHeaders = (src?: Record<string, string>): void => {
		if (!src) return;
		for (const [k, v] of Object.entries(src)) {
			// Skip unresolved "!cmd" placeholders if a static header map is passed before resolution.
			if (typeof v === "string" && !v.startsWith("!")) rawHeaders[k] = v;
		}
	};
	mergeHeaders(model.headers);
	if (typeof registry.getProviderHeaders === "function") {
		try {
			mergeHeaders(await registry.getProviderHeaders(model.provider));
		} catch (err) {
			logDiagnostic(`warn: getProviderHeaders(${model.provider}) failed: ${String(err)}`);
		}
	}
	if (typeof registry.resolveModelHeaders === "function") {
		try {
			mergeHeaders(await registry.resolveModelHeaders(model, signal));
		} catch (err) {
			logDiagnostic(`warn: resolveModelHeaders(${model.provider}/${model.id}) failed: ${String(err)}`);
		}
	} else if (typeof model.resolveHeaders === "function") {
		try {
			mergeHeaders(await model.resolveHeaders(signal));
		} catch (err) {
			logDiagnostic(`warn: model.resolveHeaders(${model.provider}/${model.id}) failed: ${String(err)}`);
		}
	}

	let apiKey: string | undefined;
	try {
		apiKey = await registry.getApiKey(model);
	} catch {
		apiKey = undefined;
	}

	const req = buildPredictionRequest(model, tail, rawHeaders, apiKey, cfg);
	if (!req) {
		logDiagnostic(`skip: no baseUrl for ${model.provider}/${model.id}`);
		return undefined;
	}

	const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
	const maxRetries = cfg.maxRetries ?? DEFAULT_MAX_RETRIES;
	let response: Response | undefined;
	let lastErr: unknown;

	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (signal?.aborted) return undefined;
		if (attempt > 0) {
			logDiagnostic(`retry #${attempt}: ${model.provider}/${model.id}`);
			onRetry?.(attempt);
		}
		const timeout = AbortSignal.timeout(timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			response = await fetch(req.url, {
				method: "POST",
				headers: req.headers,
				body: JSON.stringify(req.body),
				signal: combinedSignal,
			});
			if (response.status === 400 && model.api === "openai-responses" && model.reasoning) {
				response = await fetch(req.url, {
					method: "POST",
					headers: req.headers,
					body: JSON.stringify({ ...req.body, reasoning: { effort: "low" } }),
					signal: combinedSignal,
				});
			}
			// Retry transient server/rate-limit errors; stop immediately on 2xx or 4xx.
			if (response.ok || (response.status < 500 && response.status !== 429)) break;
			if (attempt < maxRetries) continue;
		} catch (err) {
			if (signal?.aborted) throw err;
			lastErr = err;
			if (attempt < maxRetries) continue;
			throw err;
		}
	}

	const latencyMs = Math.round(performance.now() - t0);
	if (!response) {
		throw lastErr ?? new Error("Prediction request failed");
	}
	if (!response.ok) {
		const errSnippet = (await response.text().catch(() => "")).slice(0, 160).replace(/\s+/g, " ");
		logDiagnostic(`error: ${model.provider}/${model.id} HTTP ${response.status} (${latencyMs}ms) ${errSnippet}`);
		return undefined;
	}

	const json = (await response.json()) as unknown;
	const reply = extractReplyTextFromResponse(model.api, json);
	const choices = parsePredictionChoices(reply);
	if (choices.length === 0) {
		logDiagnostic(`empty: ${model.provider}/${model.id} HTTP 200 (${latencyMs}ms) rawReplyLen=${reply.length}`);
		return undefined;
	}

	logDiagnostic(`ok: ${model.provider}/${model.id} (${latencyMs}ms) choices=${choices.length}`);
	return { choices, modelLabel: model.id, latencyMs };
}

/**
 * Run predictions via OMP's `runEphemeralTurn` against the active session model,
 * keeping the session system prompt, tool catalog, and reasoning parameters intact
 * so providers serve the request from the prompt cache.
 */
export async function fetchNativePredictions(
	runEphemeralTurn: EphemeralTurnRunner,
	entries: readonly SessionEntryLike[],
	signal?: AbortSignal,
	onRetry?: (attempt: number) => void,
	configPath = defaultConfigPath(),
): Promise<PredictionResult | undefined> {
	const hasContext = entries.some(e => e?.type === "message" || e?.type === "compaction");
	if (!hasContext) {
		logDiagnostic(`skip: native empty session (${entries.length} entries)`);
		return undefined;
	}

	const t0 = performance.now();
	const cfg = loadConfig(configPath);
	const timeoutMs = cfg.requestTimeoutMs ?? DEFAULT_NATIVE_REQUEST_TIMEOUT_MS;
	const maxRetries = cfg.maxRetries ?? DEFAULT_MAX_RETRIES;

	let result: EphemeralTurnResultLike | undefined;
	let lastErr: unknown;
	for (let attempt = 0; attempt <= maxRetries; attempt++) {
		if (signal?.aborted) return undefined;
		if (attempt > 0) {
			logDiagnostic(`retry #${attempt}: native`);
			onRetry?.(attempt);
		}
		const timeout = AbortSignal.timeout(timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
		try {
			// Omit `maxTokens` and `tools: false` so provider prompt-cache keys stay identical to the main turn.
			result = await runEphemeralTurn({
				promptText: NATIVE_PREDICTION_PROMPT,
				minimizeEffort: true,
				purpose: "composer-prediction",
				signal: combinedSignal,
			});
			break;
		} catch (err) {
			if (signal?.aborted) throw err;
			lastErr = err;
			if (attempt < maxRetries) continue;
			throw err;
		}
	}

	if (!result) {
		throw lastErr ?? new Error("Native prediction request failed");
	}

	const latencyMs = Math.round(performance.now() - t0);
	const reply = result.replyText ?? "";
	const choices = parsePredictionChoices(reply);
	const activeModel = result.assistantMessage?.model?.trim();
	const modelLabel = activeModel ? `${NATIVE_MODEL_SPEC} · ${activeModel}` : NATIVE_MODEL_SPEC;
	const cacheRead = result.assistantMessage?.usage?.cacheRead;
	const inputTokens = result.assistantMessage?.usage?.input;

	if (choices.length === 0) {
		logDiagnostic(
			`empty: ${modelLabel} (${latencyMs}ms, cacheRead=${cacheRead ?? 0}, input=${inputTokens ?? 0}) rawReplyLen=${reply.length}`,
		);
		return undefined;
	}

	logDiagnostic(
		`ok: ${modelLabel} (${latencyMs}ms, cacheRead=${cacheRead ?? 0}, input=${inputTokens ?? 0}) choices=${choices.length}`,
	);
	return { choices, modelLabel, latencyMs, cacheRead };
}
