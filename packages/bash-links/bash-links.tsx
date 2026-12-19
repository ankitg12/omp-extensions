/** @jsxImportSource @oh-my-pi/pi-tui */
import * as fsSync from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	type ExtractedLink,
	type LinkifyOptions,
	type LinkSpan,
	extractLinks,
	linkifyOutput,
} from "./extract";
import {
	attachRawSpillDetails,
	rawTextFromDetails,
	resolveArtifactsDir,
	textFromToolContent,
} from "./spill";

const MESSAGE_TYPE = "bash-links";
const DEFAULT_MAX_LINKS = 8;
const EXPANDED_MAX_LINKS = 25;
const COLLAPSED_PREVIEW_LINES = 14;

function loadJiraBases(homeDir: string): Readonly<Record<string, string>> {
	const cfgPath = path.join(homeDir, ".config", "bash-links", "jira.json");
	try {
		const parsed = JSON.parse(fsSync.readFileSync(cfgPath, "utf8")) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
		const clean: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
			if (/^[A-Z][A-Z0-9]{1,9}$/.test(key) && typeof value === "string" && /^https?:\/\//.test(value)) {
				clean[key] = value;
			}
		}
		return clean;
	} catch {
		return {};
	}
}

const BASH_DESCRIPTION = [
	"Persistent bash shell.",
	"Each call starts in the session cwd with `set -e` off; `pty` = interactive.",
	"Run finite commands directly; use `cmd &` for background jobs or `name` + `ready` for long-lived supervised services.",
	"Supply `timeout` in seconds (`0` disables the deadline unless `tools.maxTimeout` caps it); `notify` (regex) reports matching lines once backgrounded.",
].join("\n");

const EVAL_DESCRIPTION = [
	"One cell per call; top-level state persists, including across compaction. Subagents have separate kernels.",
	"A cell without `timeout` stops after 30s; pass a larger `timeout` for slow subprocesses, network calls or large scans.",
	'Python ("py"): plain Python subprocess; JS ("js"): Bun. Top-level `await` works.',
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

	let lastLinks: ExtractedLink[] = [];
	let currentCwd = process.cwd();
	let currentArtifactsDir: string | undefined;
	const homeDir = os.homedir();
	const jiraBases = loadJiraBases(homeDir);

	const linkifyOpts = (): LinkifyOptions => ({
		cwd: currentCwd,
		homeDir,
		artifactsDir: currentArtifactsDir,
		exists: fsSync.existsSync,
		jiraBases,
	});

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

	const evalParameters = t({
		language: "'py' | 'js'",
		code: "string",
		"title?": "string",
		"timeout?": "number",
		"reset?": "boolean",
	});

	const executeWithRawCapture = async (
		toolLabel: string,
		params: unknown,
		signal: AbortSignal | undefined,
		onUpdate: ((partial: unknown) => void) | undefined,
		ctx: ExtensionContext,
	) => {
		currentCwd = ctx.cwd || currentCwd;
		if (!ctx.invokeTool) {
			throw new Error(`bash-links: native ${toolLabel} tool unavailable for ctx.invokeTool delegation`);
		}
		const native = await ctx.invokeTool(params as never, { signal, onUpdate: onUpdate as never });
		const { result, artifactsDir } = await attachRawSpillDetails(
			native,
			ctx.sessionManager,
			rawText => linkifyOutput(rawText, linkifyOpts()).linkCount > 0,
		);
		currentArtifactsDir = artifactsDir ?? currentArtifactsDir;
		return result;
	};

	const renderLinkifiedCard = (
		result: { readonly content: unknown; readonly details?: unknown },
		options: { readonly isPartial: boolean; readonly expanded: boolean },
		headerPrefix: string,
		headerTitle: string,
	) => {
		if (options.isPartial) return undefined;
		const fullText = rawTextFromDetails(result.details) ?? textFromToolContent(result.content);
		if (!fullText) return undefined;

		const opts = linkifyOpts();
		// Check full output first so commands without any URLs/paths keep the untouched native card.
		const { linkCount: totalLinks } = linkifyOutput(fullText, opts);
		if (totalLinks === 0) return undefined;

		const { body, hiddenLines } = previewText(fullText, options.expanded);
		const { spans } = linkifyOutput(body, opts);
		const exitCode = exitCodeFromDetails(result.details);

		return (
			<col>
				{headerTitle ? (
					<text spans={[{ t: headerPrefix, s: "dim" }, { t: headerTitle, s: "toolTitle" }]} wrap="word" />
				) : undefined}
				<text spans={[...spans]} wrap="word" />
				{hiddenLines > 0 ? (
					<text spans={[{ t: `… (+${hiddenLines} more lines — Ctrl+O to expand)`, s: "dim" }]} />
				) : undefined}
				{exitCode !== undefined && exitCode !== 0 ? (
					<text spans={[{ t: `exit ${exitCode}`, s: "error" }]} />
				) : undefined}
			</col>
		);
	};

	// Shadow built-in `bash` via ctx.invokeTool so URLs, local://, skill://, omp://, and local file paths
	// render literally inline inside the Bash card.
	pi.registerTool({
		name: "bash",
		label: "Bash",
		description: BASH_DESCRIPTION,
		parameters: bashParameters,
		mergeCallAndResult: true,
		execute(_toolCallId, params, signal, onUpdate, ctx) {
			return executeWithRawCapture("bash", params, signal, onUpdate, ctx);
		},
		renderResult(result, options, _theme, args) {
			return renderLinkifiedCard(result, options, "$ ", commandFromArgs(args));
		},
	});

	// Shadow built-in `eval` via ctx.invokeTool with the same inline linkification.
	pi.registerTool({
		name: "eval",
		label: "Eval",
		description: EVAL_DESCRIPTION,
		parameters: evalParameters,
		mergeCallAndResult: true,
		execute(_toolCallId, params, signal, onUpdate, ctx) {
			return executeWithRawCapture("eval", params, signal, onUpdate, ctx);
		},
		renderResult(result, options, _theme, args) {
			const lang = args && typeof args === "object" && "language" in args ? String(args.language) : "eval";
			const title = args && typeof args === "object" && "title" in args && typeof args.title === "string" ? args.title : "";
			return renderLinkifiedCard(result, options, `${lang}: `, title || "cell");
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
		currentCwd = ctx.cwd || currentCwd;
		currentArtifactsDir = resolveArtifactsDir(ctx.sessionManager);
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

	pi.on("tool_result", (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (event.toolName !== "bash" && event.toolName !== "eval") return;

		const sourceText = rawTextFromDetails(event.details) ?? textFromToolContent(event.content);
		const found = extractLinks(sourceText);
		if (found.length === 0) return;

		lastLinks = found;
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
