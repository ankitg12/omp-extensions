/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type ExtractedLink, extractLinks } from "./extract";

interface LinkSpan {
	readonly t: string;
	readonly s?: string;
	readonly href?: string;
}

const MESSAGE_TYPE = "bash-links";
const SUPPORTED_TOOLS: Record<string, true> = { bash: true, eval: true };
const DEFAULT_MAX_LINKS = 8;
const EXPANDED_MAX_LINKS = 25;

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

	let turnLinks: ExtractedLink[] = [];
	let lastLinks: ExtractedLink[] = [];

	pi.registerMessageRenderer(MESSAGE_TYPE, (message, { expanded }) => {
		const links = linksFromDetails(message.details);
		if (links.length === 0) return undefined;
		const limit = expanded ? EXPANDED_MAX_LINKS : DEFAULT_MAX_LINKS;
		return <text spans={buildSpans(links, limit)} wrap="word" />;
	});

	const emitInlineLinks = (links: readonly ExtractedLink[], showAll = false): void => {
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
		turnLinks = [];
		lastLinks = [];
		// Clear any legacy aboveEditor widget left over from an earlier version before /reload.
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
		turnLinks = [];
	});

	pi.on("tool_result", (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (!SUPPORTED_TOOLS[event.toolName]) return;

		const text = textFromContent(event.content);
		const found = extractLinks(text);
		if (found.length === 0) return;

		const seen = new Set(turnLinks.map(item => item.url));
		for (const item of found) {
			if (!seen.has(item.url)) {
				seen.add(item.url);
				turnLinks.push(item);
			}
		}
	});

	pi.on("agent_end", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (turnLinks.length === 0) return;
		lastLinks = [...turnLinks];
		turnLinks = [];
		emitInlineLinks(lastLinks);
	});

	pi.registerCommand("links", {
		description: "Print clickable links from the latest bash/eval output inline",
		handler: async (_args, ctx) => {
			if (lastLinks.length === 0) {
				ctx.ui.notify("No links captured from bash/eval output yet.", "info");
				return;
			}
			emitInlineLinks(lastLinks, true);
		},
	});
}
