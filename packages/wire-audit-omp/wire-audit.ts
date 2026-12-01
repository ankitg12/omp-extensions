/**
 * wire-audit-omp — generic visibility layer for Oh My Pi (OMP).
 *
 * Surfaces everything sent to the LLM that the TUI normally hides:
 *   1. OMP core <system-notice>, <system-reminder>, <system-interrupt>, <system-instruction>
 *      blocks (including '.' -> Continue, TTSR rule violations, eval runtime snapshots, interjections).
 *   2. Hidden custom messages (`display: false`) injected by any extension.
 *   3. `tool_result` `additionalContext` injected by any middleware extension.
 *   4. Late wire-stage blocks and `systemPrompt` diffs in `before_provider_request`
 *      (Anthropic, Gemini, OpenAI Chat & Responses shapes).
 *
 * Rendered as compact dimmed transcript lines (`excludeFromContext: true`, zero tokens to LLM).
 * Expand with Ctrl+O to inspect full verbatim payloads.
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
	fingerprint: string;
}

const SYSTEM_TAG_RE = /<(system-notice|system-reminder|system-interrupt|system-instruction)(\s+[^>]*)?>([\s\S]*?)<\/\1>/g;

function hashText(text: string): string {
	return createHash("sha1").update(text).digest("hex").slice(0, 12);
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
	// Strip fenced code blocks so quoted documentation or source never false-positives.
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
			fingerprint: `${kind}:${hashText(fullText)}`,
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

	// Anthropic: payload.system (string or [{ type: "text", text }])
	if (p.system !== undefined) {
		const texts = extractMessageTexts(p.system);
		if (texts.length > 0) return texts.join("\n");
	}
	// Gemini / Vertex: payload.systemInstruction ({ parts: [{ text }] } or string)
	if (p.systemInstruction !== undefined) {
		if (typeof p.systemInstruction === "string") return p.systemInstruction;
		if (p.systemInstruction && typeof p.systemInstruction === "object") {
			const si = p.systemInstruction as Record<string, unknown>;
			const texts = extractMessageTexts(si.parts ?? si.content);
			if (texts.length > 0) return texts.join("\n");
		}
	}
	// OpenAI Responses API: payload.instructions
	if (typeof p.instructions === "string") return p.instructions;

	// OpenAI Chat / generic: leading system or developer messages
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

/** Extract non-assistant wire messages across Anthropic/OpenAI (`messages`/`input`) and Gemini (`contents`). */
export function extractWireNonAssistantTexts(payload: unknown): string[] {
	if (!payload || typeof payload !== "object") return [];
	const p = payload as Record<string, unknown>;
	const list = Array.isArray(p.messages)
		? p.messages
		: Array.isArray(p.contents)
			? p.contents
			: Array.isArray(p.input)
				? p.input
				: [];
	const out: string[] = [];
	for (const m of list) {
		if (!m || typeof m !== "object") continue;
		const rec = m as Record<string, unknown>;
		const role = typeof rec.role === "string" ? rec.role : "";
		if (role === "assistant" || role === "model") continue;
		// Skip raw tool/function responses so reading source code containing tags never false-positives.
		if (role === "tool" || role === "toolResult" || role === "function") continue;
		const parts = rec.parts ?? rec.content;
		if (Array.isArray(parts)) {
			for (const part of parts) {
				if (!part || typeof part !== "object") continue;
				const prec = part as Record<string, unknown>;
				if (prec.type === "tool_result" || prec.functionResponse !== undefined) continue;
				if (typeof prec.text === "string") out.push(prec.text);
				else if (typeof prec.input_text === "string") out.push(prec.input_text);
			}
		} else if (typeof parts === "string") {
			out.push(parts);
		}
	}
	return out;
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
		// Find first differing line to highlight what changed.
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
		fingerprint: `system-prompt-diff:${hashText(next)}`,
	};
}

/**
 * Stateful per-session tracker using multiset occurrence counting so:
 *  - historical blocks already seen on earlier turns are never re-emitted, AND
 *  - repeated identical injections on later turns (e.g. pressing '.' twice) ARE emitted every time.
 */
export class WireAuditTracker {
	private seenCounts = new Map<string, number>();
	private lastSystemPrompt = "";
	public totalEmitted = 0;
	public lastEntries: AuditEntry[] = [];

	reset(): void {
		this.seenCounts.clear();
		this.lastSystemPrompt = "";
		this.lastEntries = [];
	}

	private collectNewFromMultiset(entries: AuditEntry[]): AuditEntry[] {
		const countsNow = new Map<string, number>();
		const fresh: AuditEntry[] = [];
		for (const e of entries) {
			const nextCount = (countsNow.get(e.fingerprint) ?? 0) + 1;
			countsNow.set(e.fingerprint, nextCount);
			const prevSeen = this.seenCounts.get(e.fingerprint) ?? 0;
			if (nextCount > prevSeen) {
				fresh.push(e);
				this.seenCounts.set(e.fingerprint, nextCount);
			}
		}
		return fresh;
	}

	auditContextMessages(messages: unknown[]): AuditEntry[] {
		const found: AuditEntry[] = [];
		for (const raw of messages) {
			if (!raw || typeof raw !== "object") continue;
			const msg = raw as Record<string, unknown>;
			if (msg.customType === "wire-audit" || msg.excludeFromContext === true) continue;
			const role = typeof msg.role === "string" ? msg.role : "";

			// 1. Hidden custom messages (display: false) from any extension
			if (role === "custom" && msg.display === false) {
				const text = extractMessageTexts(msg.content).join("\n").trim();
				if (text) {
					const ctype = typeof msg.customType === "string" ? msg.customType : "custom";
					found.push({
						kind: "hidden-custom",
						label: `hidden custom (${ctype})`,
						preview: oneLinePreview(text),
						fullText: text,
						fingerprint: `hidden-custom:${ctype}:${hashText(text)}`,
					});
				}
				continue;
			}

			// 2. Skip assistant messages and raw tool results (prevents false positives on file contents)
			if (role === "assistant" || role === "toolResult" || role === "tool") continue;

			// 3. Scan user / custom / developer / system messages for OMP synthetic XML tags
			for (const text of extractMessageTexts(msg.content)) {
				found.push(...extractSystemTags(text));
			}
		}
		return this.record(this.collectNewFromMultiset(found));
	}

	auditProviderPayload(payload: unknown): AuditEntry[] {
		const fresh: AuditEntry[] = [];

		// 1. Catch any late-injected OMP synthetic tags added after `context`
		const wireTags: AuditEntry[] = [];
		for (const text of extractWireNonAssistantTexts(payload)) {
			wireTags.push(...extractSystemTags(text));
		}
		fresh.push(...this.collectNewFromMultiset(wireTags));

		// 2. Diff system prompt across turns (turn 1 establishes baseline)
		const sysPrompt = extractProviderSystemPrompt(payload);
		if (sysPrompt) {
			if (this.lastSystemPrompt && sysPrompt !== this.lastSystemPrompt) {
				const diff = diffSystemPrompt(this.lastSystemPrompt, sysPrompt);
				if (diff) fresh.push(diff);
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
			fingerprint: `tool-context:${toolName}:${hashText(text)}`,
		};
		return this.record([entry]);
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
