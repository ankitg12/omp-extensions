import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parsePredictionChoices, type SessionEntryLike } from "./helpers";

const MAX_TAIL_MESSAGES = 6;
const MAX_TAIL_CHARS = 6_000;
const MAX_MSG_CHARS = 1_500;
const REQUEST_TIMEOUT_MS = 12_000;

export const SYSTEM_PROMPT = [
	"Predict the user's next 4 most likely short, actionable follow-up messages based on the recent conversation.",
	"Output up to 4 distinct single-line messages, one per line, most likely first.",
	"Do not number, bullet, quote, or add any preamble or explanation.",
	"If there is no clear follow-up, output NO_PREDICTION.",
].join(" ");

export interface ExtensionConfig {
	model?: string;
}

export interface RegistryModelLike {
	readonly id: string;
	readonly provider: string;
	readonly api: string;
	readonly baseUrl?: string;
	readonly headers?: Record<string, string>;
	readonly resolveHeaders?: (signal?: AbortSignal) => Promise<Record<string, string>>;
}

export interface ModelRegistryLike {
	getAvailable(): readonly RegistryModelLike[];
	getApiKey(model: RegistryModelLike): Promise<string | undefined>;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
	const xdgConfigHome = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
	return path.join(xdgConfigHome, "omp", "composer-prediction-multi.json");
}

export function loadConfig(configPath = defaultConfigPath()): ExtensionConfig {
	try {
		const raw = fs.readFileSync(configPath, "utf8");
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && "model" in parsed && typeof parsed.model === "string") {
			const model = parsed.model.trim();
			return model ? { model } : {};
		}
	} catch {
		// Absent or unreadable config defaults to built-in predictions.
	}
	return {};
}

export function saveConfig(config: ExtensionConfig, configPath = defaultConfigPath()): void {
	fs.mkdirSync(path.dirname(configPath), { recursive: true });
	const clean: ExtensionConfig = config.model?.trim() ? { model: config.model.trim() } : {};
	fs.writeFileSync(configPath, `${JSON.stringify(clean, null, 2)}\n`, "utf8");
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

const MAX_COMPACTION_SUMMARY_CHARS = 2_500;

/** Build a compact tail of recent turns (and any latest compaction summary) for fast prediction. */
export function buildConversationTail(entries: readonly SessionEntryLike[]): string {
	const turns: string[] = [];
	let compactionSummary: string | undefined;
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry?.type === "compaction" && !compactionSummary && typeof entry.summary === "string") {
			const trimmed = entry.summary.trim();
			if (trimmed) {
				compactionSummary =
					trimmed.length > MAX_COMPACTION_SUMMARY_CHARS
						? `${trimmed.slice(0, MAX_COMPACTION_SUMMARY_CHARS)}…`
						: trimmed;
			}
			// Compaction marks the context boundary; keep messages collected after it.
			break;
		}
		if (turns.length >= MAX_TAIL_MESSAGES) continue;
		if (entry?.type !== "message") continue;
		const role = entry.message?.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = extractMessageText(entry.message?.content);
		if (!text) continue;
		const clipped = text.length > MAX_MSG_CHARS ? `${text.slice(0, MAX_MSG_CHARS)}…` : text;
		turns.push(`${role === "user" ? "User" : "Assistant"}: ${clipped}`);
	}
	turns.reverse();
	if (compactionSummary) {
		turns.unshift(`Compacted session summary:\n${compactionSummary}`);
	}
	let joined = turns.join("\n\n");
	if (joined.length > MAX_TAIL_CHARS) {
		joined = joined.slice(joined.length - MAX_TAIL_CHARS);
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
): PredictionHttpRequest | undefined {
	const base = model.baseUrl?.replace(/\/+$/, "");
	if (!base) return undefined;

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

	if (model.api === "anthropic-messages") {
		if (!hasAuth && usableKey) headers["x-api-key"] = usableKey;
		if (!lowerKeys.has("anthropic-version")) headers["anthropic-version"] = "2023-06-01";
		return {
			url: `${base}/v1/messages`,
			headers,
			body: {
				model: model.id,
				max_tokens: 256,
				system: SYSTEM_PROMPT,
				messages: [{ role: "user", content: tail }],
			},
		};
	}

	if (!hasAuth && usableKey) headers.Authorization = `Bearer ${usableKey}`;

	if (model.api === "openai-responses") {
		return {
			url: `${base}/responses`,
			headers,
			body: {
				model: model.id,
				instructions: SYSTEM_PROMPT,
				input: tail,
				max_output_tokens: 256,
			},
		};
	}

	// Default: openai-completions
	return {
		url: `${base}/chat/completions`,
		headers,
		body: {
			model: model.id,
			max_tokens: 256,
			messages: [
				{ role: "system", content: SYSTEM_PROMPT },
				{ role: "user", content: tail },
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
): Promise<{ choices: string[]; modelLabel: string } | undefined> {
	const model = resolvePredictionModel(registry.getAvailable(), spec);
	if (!model) return undefined;

	const tail = buildConversationTail(entries);
	if (!tail) return undefined;

	const resolvedHeaders: Record<string, string> = {
		...(model.headers ?? {}),
		...(model.resolveHeaders ? await model.resolveHeaders(signal) : {}),
	};
	let apiKey: string | undefined;
	try {
		apiKey = await registry.getApiKey(model);
	} catch {
		apiKey = undefined;
	}

	const req = buildPredictionRequest(model, tail, resolvedHeaders, apiKey);
	if (!req) return undefined;

	const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
	const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

	const response = await fetch(req.url, {
		method: "POST",
		headers: req.headers,
		body: JSON.stringify(req.body),
		signal: combinedSignal,
	});
	if (!response.ok) return undefined;

	const json = (await response.json()) as unknown;
	const reply = extractReplyTextFromResponse(model.api, json);
	const choices = parsePredictionChoices(reply);
	if (choices.length === 0) return undefined;

	return { choices, modelLabel: model.id };
}
