/**
 * wire-audit-omp — generic visibility layer for Oh My Pi (OMP).
 *
 * Surfaces hidden/synthetic blocks sent to the LLM on the CURRENT turn only:
 *   1. OMP core <system-notice>, <system-reminder>, <system-interrupt>, <system-instruction>
 *      blocks (including '.' -> Continue, TTSR rule violations, eval runtime snapshots, interjections).
 *   2. Hidden custom messages (`display: false`) injected by any extension.
 *   3. `tool_result` `additionalContext` injected by any middleware extension.
 *   4. Mid-session `systemPrompt` diffs in `before_provider_request`
 *      (Anthropic, Gemini, OpenAI Chat & Responses shapes).
 *
 * Key invariants:
 *   - Tail-only slicing: only inspects messages AFTER the last assistant/model reply, so
 *     session resume/restart never replays historical notices or reminders.
 *   - Canonical body deduplication: `context` (`hidden custom`) and `before_provider_request`
 *     (serialized wire `<system-*>`) hash the same normalized body so a block never emits twice.
 *   - Skips OMP ephemeral side-channel requests (`Ephemeral side-channel turn`) so background
 *     composer-prediction/helper calls neither spam the transcript nor skew `systemPrompt` diffs.
 *   - Zero LLM token cost (`excludeFromContext: true`; expand verbatim payload with Ctrl+O).
 *     Note: per OMP's `excludeFromContext` contract, rows emitted during a live run are drawn
 *     when the turn settles.
 *
 * Register LAST in config.yml extensions so middleware hooks run after all other extensions.
 */

import { createHash } from "node:crypto";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export type AuditKind =
	| "system-notice"
	| "system-reminder"
	| "system-interrupt"
	| "system-instruction"
	| "hidden-custom"
	| "tool-context"
	| "system-prompt-diff";

export interface AuditEntry {
	kind: AuditKind;
	label: string;
	preview: string;
	fullText: string;
	canonicalKey: string;
}

const SYSTEM_TAG_RE = /<(system-notice|system-reminder|system-interrupt|system-instruction)(\s+[^>]*)?>([\s\S]*?)<\/\1>/g;
const EPHEMERAL_SIDE_CHANNEL_MARKER = "Ephemeral side-channel turn";

function hashText(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

/** Normalize body text by stripping outer `<system-*>` wrapper tags and collapsing whitespace. */
export function canonicalBodyKey(text: string): string {
	const stripped = text
		.replace(/<\/?(system-notice|system-reminder|system-interrupt|system-instruction)(?:\s+[^>]*)?>/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return hashText(stripped);
}

export function oneLinePreview(text: string, maxChars = 110): string {
	const compact = text.replace(/\s+/g, " ").trim();
	return compact.length <= maxChars ? compact : `${compact.slice(0, maxChars - 1)}…`;
}

function parseTagAttrs(rawAttrs: string | undefined): string {
	if (!rawAttrs) return "";
	const attrs: string[] = [];
	const attrRe = /([a-zA-Z0-9_-]+)=["']([^"']+)["']/g;
	for (const m of rawAttrs.matchAll(attrRe)) {
		if (m[1] === "rule" || m[1] === "reason") attrs.push(`${m[1]}=${m[2]}`);
	}
	return attrs.length > 0 ? ` (${attrs.join(", ")})` : "";
}

/** Extract OMP synthetic XML tags from a text string, ignoring fenced code blocks. */
export function extractSystemTags(text: string): AuditEntry[] {
	if (!text || !text.includes("<system-")) return [];
	const scrubbed = text.replace(/```[\s\S]*?```/g, "");
	const out: AuditEntry[] = [];
	for (const match of scrubbed.matchAll(SYSTEM_TAG_RE)) {
		const kind = match[1] as AuditKind;
		const attrSuffix = parseTagAttrs(match[2]);
		const body = (match[3] ?? "").trim();
		if (!body) continue;
		const fullText = match[0].trim();
		out.push({
			kind,
			label: `${kind}${attrSuffix}`,
			preview: oneLinePreview(body),
			fullText,
			canonicalKey: canonicalBodyKey(body),
		});
	}
	return out;
}

/** Collect plain text parts from OMP Message or provider wire message content shapes. */
export function extractMessageTexts(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	const out: string[] = [];
	for (const part of content) {
		if (typeof part === "string") {
			out.push(part);
		} else if (part && typeof part === "object") {
			const rec = part as Record<string, unknown>;
			if (typeof rec.text === "string") out.push(rec.text);
			else if (typeof rec.input_text === "string") out.push(rec.input_text);
		}
	}
	return out;
}

/** Extract the provider-specific system prompt text across Anthropic, Gemini, and OpenAI payloads. */
export function extractProviderSystemPrompt(payload: unknown): string {
	if (!payload || typeof payload !== "object") return "";
	const p = payload as Record<string, unknown>;

	if (p.system !== undefined) {
		const texts = extractMessageTexts(p.system);
		if (texts.length > 0) return texts.join("\n");
	}
	if (p.systemInstruction !== undefined) {
		if (typeof p.systemInstruction === "string") return p.systemInstruction;
		if (p.systemInstruction && typeof p.systemInstruction === "object") {
			const si = p.systemInstruction as Record<string, unknown>;
			const texts = extractMessageTexts(si.parts ?? si.content);
			if (texts.length > 0) return texts.join("\n");
		}
	}
	if (typeof p.instructions === "string") return p.instructions;

	const msgs = Array.isArray(p.messages) ? p.messages : Array.isArray(p.input) ? p.input : [];
	const sysChunks: string[] = [];
	for (const m of msgs) {
		if (!m || typeof m !== "object") continue;
		const rec = m as Record<string, unknown>;
		if (rec.role === "system" || rec.role === "developer") {
			sysChunks.push(...extractMessageTexts(rec.content));
		}
	}
	return sysChunks.join("\n");
}

/** Slice an array of messages to only those strictly AFTER the last assistant/model message. */
function sliceAfterLastAssistant<T>(messages: T[]): { tail: T[]; lastAssistantIndex: number } {
	let lastAssistantIndex = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const item = messages[i];
		if (!item || typeof item !== "object") continue;
		const role = (item as Record<string, unknown>).role;
		if (role === "assistant" || role === "model") {
			lastAssistantIndex = i;
			break;
		}
	}
	return { tail: messages.slice(lastAssistantIndex + 1), lastAssistantIndex };
}

/** Extract non-assistant wire message texts strictly after the last assistant/model message. */
export function extractWireTailTexts(payload: unknown): { texts: string[]; lastAssistantIndex: number } {
	if (!payload || typeof payload !== "object") return { texts: [], lastAssistantIndex: -1 };
	const p = payload as Record<string, unknown>;
	const list = Array.isArray(p.messages)
		? p.messages
		: Array.isArray(p.contents)
			? p.contents
			: Array.isArray(p.input)
				? p.input
				: [];
	const { tail, lastAssistantIndex } = sliceAfterLastAssistant(list);
	const texts: string[] = [];
	for (const m of tail) {
		if (!m || typeof m !== "object") continue;
		const rec = m as Record<string, unknown>;
		const role = typeof rec.role === "string" ? rec.role : "";
		if (role === "tool" || role === "toolResult" || role === "function") continue;
		const parts = rec.parts ?? rec.content;
		if (Array.isArray(parts)) {
			for (const part of parts) {
				if (!part || typeof part !== "object") continue;
				const prec = part as Record<string, unknown>;
				if (prec.type === "tool_result" || prec.functionResponse !== undefined) continue;
				if (typeof prec.text === "string") texts.push(prec.text);
				else if (typeof prec.input_text === "string") texts.push(prec.input_text);
			}
		} else if (typeof parts === "string") {
			texts.push(parts);
		}
	}
	return { texts, lastAssistantIndex };
}

/** Compute a concise diff summary when the system prompt changes between turns. */
export function diffSystemPrompt(prev: string, next: string): AuditEntry | null {
	if (!prev || prev === next) return null;
	const delta = next.length - prev.length;
	const sign = delta >= 0 ? "+" : "";
	let addedText = "";
	if (next.startsWith(prev)) {
		addedText = next.slice(prev.length).trim();
	} else {
		const prevLines = new Set(prev.split("\n"));
		const newLines = next.split("\n").filter(l => l.trim() && !prevLines.has(l));
		addedText = newLines.join("\n").trim();
	}
	const preview = addedText
		? `${sign}${delta} chars: ${oneLinePreview(addedText, 90)}`
		: `${sign}${delta} chars (${prev.length} -> ${next.length})`;
	return {
		kind: "system-prompt-diff",
		label: `systemPrompt (${sign}${delta} chars)`,
		preview,
		fullText: addedText || `systemPrompt changed (${prev.length} -> ${next.length} chars)`,
		canonicalKey: `sysdiff:${hashText(next)}`,
	};
}

/**
 * Per-turn tracker with tail-only slicing and canonical body deduplication:
 *  - Only inspects messages AFTER the last assistant/model reply (never replays session history).
 *  - Deduplicates within the current turn by normalized body hash across `context` and `before_provider_request`.
 *  - Resets per-turn dedup whenever the assistant boundary advances (`beginTurn()` or higher assistant index).
 */
export class WireAuditTracker {
	private turnSeenKeys = new Set<string>();
	private lastContextAssistantIdx = -2;
	private lastSystemPrompt = "";
	public totalEmitted = 0;
	public lastEntries: AuditEntry[] = [];

	reset(): void {
		this.turnSeenKeys.clear();
		this.lastContextAssistantIdx = -2;
		this.lastSystemPrompt = "";
		this.lastEntries = [];
	}

	beginTurn(): void {
		this.turnSeenKeys.clear();
	}

	private dedupeForTurn(entries: AuditEntry[]): AuditEntry[] {
		const fresh: AuditEntry[] = [];
		for (const e of entries) {
			if (this.turnSeenKeys.has(e.canonicalKey)) continue;
			this.turnSeenKeys.add(e.canonicalKey);
			fresh.push(e);
		}
		return fresh;
	}

	auditContextMessages(messages: unknown[]): AuditEntry[] {
		const { tail, lastAssistantIndex } = sliceAfterLastAssistant(messages);
		if (lastAssistantIndex !== this.lastContextAssistantIdx) {
			this.turnSeenKeys.clear();
			this.lastContextAssistantIdx = lastAssistantIndex;
		}

		// Skip ephemeral side-channel requests entirely.
		for (const raw of tail) {
			if (!raw || typeof raw !== "object") continue;
			const texts = extractMessageTexts((raw as Record<string, unknown>).content);
			if (texts.some(t => t.includes(EPHEMERAL_SIDE_CHANNEL_MARKER))) return [];
		}

		const found: AuditEntry[] = [];
		for (const raw of tail) {
			if (!raw || typeof raw !== "object") continue;
			const msg = raw as Record<string, unknown>;
			if (msg.customType === "wire-audit" || msg.excludeFromContext === true) continue;
			const role = typeof msg.role === "string" ? msg.role : "";

			// 1. Hidden custom messages (display: false) from any extension
			if (role === "custom" && msg.display === false) {
				const text = extractMessageTexts(msg.content).join("\n").trim();
				if (text) {
					const ctype = typeof msg.customType === "string" ? msg.customType : "custom";
					// If the custom message wraps a `<system-*>` tag, unwrap its preview cleanly.
					const tags = extractSystemTags(text);
					if (tags.length > 0) {
						for (const t of tags) {
							found.push({
								...t,
								label: `${t.kind} (${ctype})`,
							});
						}
					} else {
						found.push({
							kind: "hidden-custom",
							label: `hidden custom (${ctype})`,
							preview: oneLinePreview(text),
							fullText: text,
							canonicalKey: canonicalBodyKey(text),
						});
					}
				}
				continue;
			}

			// 2. Skip raw tool results (prevents false positives on file contents)
			if (role === "toolResult" || role === "tool") continue;

			// 3. Scan user / developer / custom / system messages for OMP synthetic XML tags
			for (const text of extractMessageTexts(msg.content)) {
				found.push(...extractSystemTags(text));
			}
		}
		return this.record(this.dedupeForTurn(found));
	}

	auditProviderPayload(payload: unknown): AuditEntry[] {
		const { texts } = extractWireTailTexts(payload);

		// Never audit or update systemPrompt baseline on OMP internal side-channel turns.
		if (texts.some(t => t.includes(EPHEMERAL_SIDE_CHANNEL_MARKER))) return [];

		const fresh: AuditEntry[] = [];

		// 1. Catch any late-injected OMP synthetic tags added after `context` (canonical dedup prevents repeats)
		const wireTags: AuditEntry[] = [];
		for (const text of texts) {
			wireTags.push(...extractSystemTags(text));
		}
		fresh.push(...this.dedupeForTurn(wireTags));

		// 2. Diff system prompt across real turns (first real turn establishes baseline)
		const sysPrompt = extractProviderSystemPrompt(payload);
		if (sysPrompt) {
			if (this.lastSystemPrompt && sysPrompt !== this.lastSystemPrompt) {
				const diff = diffSystemPrompt(this.lastSystemPrompt, sysPrompt);
				if (diff) fresh.push(...this.dedupeForTurn([diff]));
			}
			this.lastSystemPrompt = sysPrompt;
		}

		return this.record(fresh);
	}

	auditToolAdditionalContext(toolName: string, additionalContext: unknown): AuditEntry[] {
		if (typeof additionalContext !== "string" || !additionalContext.trim()) return [];
		const text = additionalContext.trim();
		const entry: AuditEntry = {
			kind: "tool-context",
			label: `tool_result.additionalContext (${toolName})`,
			preview: oneLinePreview(text),
			fullText: text,
			canonicalKey: canonicalBodyKey(text),
		};
		return this.record(this.dedupeForTurn([entry]));
	}

	private record(entries: AuditEntry[]): AuditEntry[] {
		if (entries.length > 0) {
			this.totalEmitted += entries.length;
			this.lastEntries = entries;
		}
		return entries;
	}
}

function wrapLine(text: string, maxWidth: number): string[] {
	if (maxWidth <= 0 || text.length <= maxWidth) return [text];
	const out: string[] = [];
	let rest = text;
	while (rest.length > maxWidth) {
		const slice = rest.slice(0, maxWidth);
		const breakAt = slice.lastIndexOf(" ");
		const cut = breakAt > Math.floor(maxWidth * 0.4) ? breakAt : maxWidth;
		out.push(rest.slice(0, cut));
		rest = rest.slice(cut).replace(/^\s+/, "");
	}
	if (rest.length > 0) out.push(rest);
	return out;
}

export default function wireAuditExtension(pi: ExtensionAPI) {
	const tracker = new WireAuditTracker();
	let enabled = true;

	pi.registerMessageRenderer?.("wire-audit", (message, options, theme) => {
		const details =
			"details" in message && message.details && typeof message.details === "object"
				? (message.details as { entries?: AuditEntry[] })
				: undefined;
		const entries = Array.isArray(details?.entries) ? details.entries : [];
		const expanded = Boolean(options?.expanded);

		const lines: string[] = [];
		if (entries.length === 0) {
			const raw = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
			lines.push(...raw.split("\n"));
		} else {
			for (const e of entries) {
				if (expanded) {
					lines.push(`[${e.label}]`);
					lines.push(...e.fullText.split("\n").map(l => `  ${l}`));
				} else {
					lines.push(`• ${e.label}: ${e.preview}`);
				}
			}
		}

		return {
			render: (width: number) => {
				const innerWidth = Math.max(10, width - 2);
				const hint = expanded ? "" : " (Ctrl+O to expand)";
				const header = theme.fg("muted", `│ [wire-audit → llm]${hint}`.slice(0, width));
				const rows: string[] = [header];
				for (const line of lines) {
					for (const chunk of wrapLine(line, innerWidth)) {
						rows.push(theme.fg("dim", `│ ${chunk}`));
					}
				}
				return rows;
			},
			isTranscriptBlockCompact: () => true,
		};
	});

	function emitAudit(entries: AuditEntry[]): void {
		if (!enabled || entries.length === 0) return;
		const summary = entries.map(e => `${e.label}: ${e.preview}`).join("\n");
		try {
			pi.sendMessage?.({
				customType: "wire-audit",
				content: summary,
				display: true,
				excludeFromContext: true,
				details: { entries },
			} as Parameters<ExtensionAPI["sendMessage"]>[0]);
		} catch {
			// Headless / RPC runtimes without UI message delivery ignore silently.
		}
	}

	pi.on("session_start", () => tracker.reset());
	pi.on("session_switch", () => tracker.reset());
	pi.on("session_tree", () => tracker.reset());
	pi.on("session_compact", () => tracker.reset());
	// Do NOT clear dedup on `turn_start`: OMP fires `context` -> `turn_start` -> `before_provider_request`
	// within the same LLM request. `lastContextAssistantIdx` advancing resets per-turn dedup automatically.
	pi.on("turn_end", () => tracker.beginTurn());

	pi.on("context", event => {
		if (!enabled || !Array.isArray(event?.messages)) return undefined;
		emitAudit(tracker.auditContextMessages(event.messages));
		return undefined;
	});

	pi.on("before_provider_request", event => {
		if (!enabled || !event) return undefined;
		emitAudit(tracker.auditProviderPayload(event.payload));
		return undefined;
	});

	pi.on("tool_result", event => {
		if (!enabled || !event || typeof event !== "object") return undefined;
		const rec = event as Record<string, unknown>;
		const toolName = typeof rec.toolName === "string" ? rec.toolName : "tool";
		const additional = rec.additionalContext;
		if (typeof additional === "string" && additional.trim()) {
			emitAudit(tracker.auditToolAdditionalContext(toolName, additional));
		}
		return undefined;
	});

	pi.registerCommand("wire-audit", {
		description: "Toggle or inspect hidden LLM wire injections (on | off | status | last)",
		handler: async (args, ctx) => {
			const sub = (args ?? "").trim().toLowerCase();
			if (sub === "off") {
				enabled = false;
				ctx.ui?.notify?.("[wire-audit] paused for this session", "info");
				return;
			}
			if (sub === "on") {
				enabled = true;
				ctx.ui?.notify?.("[wire-audit] active", "info");
				return;
			}
			if (sub === "last") {
				if (tracker.lastEntries.length === 0) {
					ctx.ui?.notify?.("[wire-audit] no hidden injections captured yet this session", "info");
					return;
				}
				const text = tracker.lastEntries.map(e => `[${e.label}]\n${e.fullText}`).join("\n\n");
				ctx.ui?.notify?.(text, "info");
				return;
			}
			ctx.ui?.notify?.(
				`[wire-audit] ${enabled ? "on" : "off"} — ${tracker.totalEmitted} hidden block(s) surfaced this session`,
				"info",
			);
		},
	});
}
