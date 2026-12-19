/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type ExtractedLink, extractLinks } from "./extract";

interface LinkSpan {
	readonly t: string;
	readonly s?: string;
	readonly href?: string;
}

const WIDGET_KEY = "bash-links";
const DEFAULT_MAX_LINKS = 8;
const EXPANDED_MAX_LINKS = 25;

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
		spans.push({ t: `  (+${hidden} more: /links)`, s: "dim" });
	}
	return spans;
}

export default function bashLinksExtension(pi: ExtensionAPI) {
	pi.setLabel("bash-links");

	let latestLinks: ExtractedLink[] = [];
	let showAll = false;
	let resetOnNextBash = false;

	const renderWidget = (ctx: ExtensionContext): void => {
		if (!ctx.hasUI) return;
		if (latestLinks.length === 0) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		const snapshot = [...latestLinks];
		const limit = showAll ? EXPANDED_MAX_LINKS : DEFAULT_MAX_LINKS;
		ctx.ui.setWidget(
			WIDGET_KEY,
			() => <text spans={buildSpans(snapshot, limit)} wrap="word" />,
			{ placement: "aboveEditor" },
		);
	};

	const clearAll = (ctx: ExtensionContext): void => {
		latestLinks = [];
		showAll = false;
		resetOnNextBash = false;
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	};

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		clearAll(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		clearAll(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		resetOnNextBash = true;
	});

	pi.on("tool_result", (event, ctx) => {
		if (ctx.agent?.kind === "sub") return;
		if (event.toolName !== "bash") return;
		const text = textFromContent(event.content);
		const found = extractLinks(text);
		if (found.length === 0) return;

		if (resetOnNextBash) {
			latestLinks = [];
			showAll = false;
			resetOnNextBash = false;
		}

		const seen = new Set(latestLinks.map(item => item.url));
		for (const item of found) {
			if (!seen.has(item.url)) {
				seen.add(item.url);
				latestLinks.push(item);
			}
		}
		renderWidget(ctx);
	});

	pi.registerCommand("links", {
		description: "Show all or clear clickable links from recent Bash output (/links [clear])",
		handler: async (args, ctx) => {
			const trimmed = (args ?? "").trim().toLowerCase();
			if (trimmed === "clear" || trimmed === "off") {
				clearAll(ctx);
				return;
			}
			if (latestLinks.length === 0) {
				ctx.ui.notify("No links captured from Bash output yet.", "info");
				return;
			}
			showAll = !showAll;
			renderWidget(ctx);
		},
	});
}
