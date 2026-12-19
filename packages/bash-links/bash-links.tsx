/** @jsxImportSource @oh-my-pi/pi-tui */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type ExtractedLink, type LinkSpan, extractLinks, findRawArtifactId, linkifyOutput } from "./extract";

const MESSAGE_TYPE = "bash-links";
const DEFAULT_MAX_LINKS = 8;
const EXPANDED_MAX_LINKS = 25;
const COLLAPSED_PREVIEW_LINES = 14;
const MAX_RAW_CAPTURE_BYTES = 32_768;

const BASH_DESCRIPTION = [
	"Persistent bash shell.",
	"Each call starts in the session cwd with `set -e` off; `pty` = interactive.",
	"Run finite commands directly; use `cmd &` for background jobs or `name` + `ready` for long-lived supervised services.",
	"Supply `timeout` in seconds (`0` disables the deadline unless `tools.maxTimeout` caps it); `notify` (regex) reports matching lines once backgrounded.",
].join("\n");

function previewText(text: string, expanded: boolean): { readonly body: string; readonly hiddenLines: number } {
	if (expanded) return { body: text, hiddenLines: 0 };
	const lines = text.split("\n");
	if (lines.length <= COLLAPSED_PREVIEW_LINES) return { body: text, hiddenLines: 0 };
	return {
		body: lines.slice(0, COLLAPSED_PREVIEW_LINES).join("\n"),
		hiddenLines: lines.length - COLLAPSED_PREVIEW_LINES,
	};
}

function commandFromArgs(args: unknown): string {
	if (args && typeof args === "object" && "command" in args && typeof args.command === "string") {
		return args.command;
	}
	return "";
}

function exitCodeFromDetails(details: unknown): number | undefined {
	if (details && typeof details === "object" && "exitCode" in details && typeof details.exitCode === "number") {
		return details.exitCode;
	}
	return undefined;
}

function rawTextFromDetails(details: unknown): string | undefined {
	if (
		details &&
		typeof details === "object" &&
		"__bashLinksRaw" in details &&
		typeof details.__bashLinksRaw === "string"
	) {
		return details.__bashLinksRaw;
	}
	return undefined;
}

async function readSpillArtifact(
	artifactId: string,
	artifactsDir: string | null | undefined,
): Promise<string | undefined> {
	if (!artifactsDir) return undefined;
	// OMP stores `local://<id>.log` spills at `<artifactsDir>/local/<id>.log` (legacy: `<artifactsDir>/<id>.log`).
	const candidates = [
		path.join(artifactsDir, "local", `${artifactId}.log`),
		path.join(artifactsDir, `${artifactId}.log`),
	];
	for (const artifactPath of candidates) {
		try {
			const stat = await fs.stat(artifactPath);
			if (stat.size > 0 && stat.size <= MAX_RAW_CAPTURE_BYTES) {
				return await fs.readFile(artifactPath, "utf8");
			}
		} catch {
			// try next candidate
		}
	}
	return undefined;
}

function linksFromDetails(details: unknown): ExtractedLink[] {
	if (!details || typeof details !== "object" || !("links" in details)) return [];
	const raw = details.links;
	if (!Array.isArray(raw)) return [];
	const result: ExtractedLink[] = [];
	for (const item of raw) {
		if (
			item &&
			typeof item === "object" &&
			"url" in item &&
			typeof item.url === "string" &&
			"label" in item &&
			typeof item.label === "string"
		) {
			result.push({ url: item.url, label: item.label });
		}
	}
	return result;
}

function textFromContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const item of content) {
		if (
			item &&
			typeof item === "object" &&
			"type" in item &&
			item.type === "text" &&
			"text" in item &&
			typeof item.text === "string" &&
			item.text.length > 0
		) {
			parts.push(item.text);
		}
	}
	return parts.join("\n");
}

function buildSpans(links: readonly ExtractedLink[], maxLinks: number): LinkSpan[] {
	const visible = links.slice(0, maxLinks);
	const spans: LinkSpan[] = [{ t: "Links ", s: "dim" }];
	visible.forEach((link, idx) => {
		if (idx > 0) spans.push({ t: "  ·  ", s: "dim" });
		spans.push({ t: `${idx + 1}. ${link.label}`, s: "accent underline", href: link.url });
	});
	const hidden = links.length - visible.length;
	if (hidden > 0) {
		spans.push({ t: `  (+${hidden} more: Ctrl+O or /links)`, s: "dim" });
	}
	return spans;
}

export default function bashLinksExtension(pi: ExtensionAPI) {
	pi.setLabel("bash-links");

	let evalTurnLinks: ExtractedLink[] = [];
	let lastLinks: ExtractedLink[] = [];

	const t = pi.arktype;
	const readySchema = t({
		"log?": "string",
		"port?": "number",
		"host?": "string",
		"timeout?": "number",
	});
	const bashParameters = t({
		command: "string",
		"timeout?": "number",
		"pty?": "boolean",
		"async?": "boolean",
		"notify?": "string",
		"name?": "string",
		"ready?": readySchema,
	});

	// Shadow built-in `bash` via ctx.invokeTool so URLs render literally inline inside the Bash card.
	// Commands without URLs (or still streaming) return undefined to keep the native Bash card untouched.
	pi.registerTool({
		name: "bash",
		label: "Bash",
		description: BASH_DESCRIPTION,
		parameters: bashParameters,
		mergeCallAndResult: true,
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (!ctx.invokeTool) {
				throw new Error("bash-links: native bash tool unavailable for ctx.invokeTool delegation");
			}
			const native = await ctx.invokeTool(params, { signal, onUpdate });
			// Native `bash` OutputSink runs column-truncation (120B) and line-elision before returning,
			// spilling the complete pre-truncation stdout to `<sessionDir>/<id>.log`.
			const contentText = textFromContent(native.content);
			const spillId = findRawArtifactId(contentText);
			const artifactsDir =
				ctx.sessionManager.getArtifactsDir?.() ??
				ctx.sessionManager.getSessionFile()?.replace(/\.jsonl$/, "");
			const spillText = spillId ? await readSpillArtifact(spillId, artifactsDir) : undefined;
			const rawText = spillText ?? contentText;
			if (rawText && rawText.length <= MAX_RAW_CAPTURE_BYTES && linkifyOutput(rawText).linkCount > 0) {
				const baseDetails =
					native.details && typeof native.details === "object"
						? (native.details as Record<string, unknown>)
						: {};
				return {
					...native,
					details: { ...baseDetails, __bashLinksRaw: rawText },
				};
			}
			return native;
		},
		renderResult(result, options, _theme, args) {
			if (options.isPartial) return undefined;
			const fullText = rawTextFromDetails(result.details) ?? textFromContent(result.content);
			if (!fullText) return undefined;

			// Check full output first so commands without any URLs keep the untouched native Bash card.
			const { linkCount: totalLinks } = linkifyOutput(fullText);
			if (totalLinks === 0) return undefined;

			const { body, hiddenLines } = previewText(fullText, options.expanded);
			const { spans } = linkifyOutput(body);
			const cmd = commandFromArgs(args);
			const exitCode = exitCodeFromDetails(result.details);

			return (
				<col>
					{cmd ? <text spans={[{ t: "$ ", s: "dim" }, { t: cmd, s: "toolTitle" }]} wrap="word" /> : undefined}
					<text spans={[...spans]} wrap="word" />
					{hiddenLines > 0 ? (
						<text spans={[{ t: `… (+${hiddenLines} more lines — Ctrl+O to expand)`, s: "dim" }]} />
					) : undefined}
					{exitCode !== undefined && exitCode !== 0 ? (
						<text spans={[{ t: `exit ${exitCode}`, s: "error" }]} />
					) : undefined}
				</col>
			);
		},
	});

	// Keep zero-token citation row for `eval` (and `/links` command).
	pi.registerMessageRenderer(MESSAGE_TYPE, (message, { expanded }) => {
		const links = linksFromDetails(message.details);
		if (links.length === 0) return undefined;
		const limit = expanded ? EXPANDED_MAX_LINKS : DEFAULT_MAX_LINKS;
		return <text spans={buildSpans(links, limit)} wrap="word" />;
	});

	const emitCitationRow = (links: readonly ExtractedLink[], showAll = false): void => {
		if (links.length === 0) return;
		const slice = showAll ? links.slice(0, EXPANDED_MAX_LINKS) : [...links];
		pi.sendMessage({
			customType: MESSAGE_TYPE,
			content: "",
			display: true,
			excludeFromContext: true,
			details: { links: slice },
		});
	};

	const resetState = (ctx: ExtensionContext): void => {
		evalTurnLinks = [];
		lastLinks = [];
		if (ctx.hasUI) ctx.ui.setWidget(MESSAGE_TYPE, undefined);
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		resetState(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		resetState(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		evalTurnLinks = [];
	});

	pi.on("tool_result", (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (event.toolName !== "bash" && event.toolName !== "eval") return;

		const sourceText = rawTextFromDetails(event.details) ?? textFromContent(event.content);
		const found = extractLinks(sourceText);
		if (found.length === 0) return;

		lastLinks = found;
		if (event.toolName === "eval") {
			const seen = new Set(evalTurnLinks.map(item => item.url));
			for (const item of found) {
				if (!seen.has(item.url)) {
					seen.add(item.url);
					evalTurnLinks.push(item);
				}
			}
		}
	});

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (evalTurnLinks.length === 0) return;
		const batch = [...evalTurnLinks];
		evalTurnLinks = [];
		emitCitationRow(batch);
	});

	pi.registerCommand("links", {
		description: "Print clickable links from the latest bash/eval output",
		handler: async (_args, ctx) => {
			if (lastLinks.length === 0) {
				ctx.ui.notify("No links captured from bash/eval output yet.", "info");
				return;
			}
			emitCitationRow(lastLinks, true);
		},
	});
}
