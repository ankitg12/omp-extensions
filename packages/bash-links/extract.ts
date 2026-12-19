export interface ExtractedLink {
	readonly url: string;
	readonly label: string;
}

const MARKDOWN_LINK_RE = /\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)<>]+)\)/g;
const BARE_URL_RE = /https?:\/\/[^\s"'<>()[\]{}|^`]+/g;
const SLACK_RESULT_CHANNEL_RE = /^Channel:\s*(#\S+|[^\n(]+?)(?:\s*\(ID:\s*[A-Z0-9]+\))?\s*$/;
const SLACK_RESULT_FROM_RE = /^From:\s*([^\n<(]+?)(?:\s*<[^>]+>)?(?:\s*\(ID:\s*[A-Z0-9]+\))?\s*$/;
const SLACK_PERMALINK_RE = /^Permalink:\s*(?:\[[^\]]*\]\()?(https?:\/\/[^\s)…]+)(…|\))?\s*$/;

export function cleanUrl(raw: string): string {
	return raw
		.replace(/[.,;:!?]+$/, "")
		.replace(/[)\]}]+$/, "")
		.replace(/['"]+$/, "")
		.replace(/>$/, "");
}

function normalizeTruncatedSlackUrl(url: string, wasTruncated: boolean): string {
	if (!wasTruncated) return url;
	// If OMP truncated a Slack permalink mid-query (?thread_ts=…), keep the valid message URL.
	const slackArchive = /^(https?:\/\/[^/]+\.slack\.com\/archives\/[A-Z0-9]+\/p\d+)/.exec(url);
	return slackArchive?.[1] ?? "";
}

function shortHostLabel(url: string): string {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.replace(/^www\./, "");
		const segments = parsed.pathname.split("/").filter(Boolean);
		if (host.endsWith(".slack.com") && segments[0] === "archives" && segments[1]) {
			return `slack/${segments[1]}`;
		}
		if (segments.length === 0) return host;
		const tail = segments.slice(-2).join("/");
		const candidate = `${host}/${tail}`;
		return candidate.length > 42 ? `${candidate.slice(0, 39)}…` : candidate;
	} catch {
		return url.length > 42 ? `${url.slice(0, 39)}…` : url;
	}
}

function firstName(from: string): string {
	const trimmed = from.trim();
	const first = trimmed.split(/\s+/)[0] ?? trimmed;
	return first.length > 18 ? `${first.slice(0, 17)}…` : first;
}

/**
 * Extract unique clickable links from Bash tool output.
 * Recognizes Slack search cards (Channel / From / Permalink), Markdown links,
 * and bare http(s) URLs.
 */
export function extractLinks(text: string): ExtractedLink[] {
	if (!text || !text.includes("http")) return [];

	const seen = new Set<string>();
	const links: ExtractedLink[] = [];
	const push = (rawUrl: string, label?: string): void => {
		if (rawUrl.endsWith("…")) {
			const recovered = normalizeTruncatedSlackUrl(rawUrl.slice(0, -1), true);
			if (!recovered) return;
			rawUrl = recovered;
		}
		const url = cleanUrl(rawUrl);
		if (url.length <= 10 || url.includes("…") || seen.has(url)) return;
		seen.add(url);
		const cleanLabel = label?.trim();
		links.push({
			url,
			label: cleanLabel && cleanLabel.toLowerCase() !== "link" ? cleanLabel : shortHostLabel(url),
		});
	};

	// Pass 1: Slack search result cards (preserve Channel + From context for Permalink).
	let currentChannel: string | undefined;
	let currentFrom: string | undefined;
	for (const line of text.split(/\r?\n/)) {
		if (line.startsWith("### Result ") || line.trim() === "---") {
			currentChannel = undefined;
			currentFrom = undefined;
			continue;
		}
		const chMatch = SLACK_RESULT_CHANNEL_RE.exec(line);
		if (chMatch) {
			currentChannel = chMatch[1]?.trim();
			continue;
		}
		const fromMatch = SLACK_RESULT_FROM_RE.exec(line);
		if (fromMatch) {
			currentFrom = fromMatch[1]?.trim();
			continue;
		}
		const permMatch = SLACK_PERMALINK_RE.exec(line);
		if (permMatch) {
			const raw = permMatch[1];
			const truncated = permMatch[2] === "…";
			const url = raw ? normalizeTruncatedSlackUrl(raw, truncated) : "";
			if (url) {
				const parts = [currentChannel, currentFrom ? firstName(currentFrom) : undefined].filter(Boolean);
				push(url, parts.length > 0 ? parts.join(" · ") : undefined);
			}
		}
	}

	// Pass 2: Markdown [label](https://...) links.
	MARKDOWN_LINK_RE.lastIndex = 0;
	for (const match of text.matchAll(MARKDOWN_LINK_RE)) {
		const label = match[1];
		const url = match[2];
		if (url) push(url, label);
	}

	// Pass 3: Bare http(s) URLs.
	BARE_URL_RE.lastIndex = 0;
	for (const match of text.matchAll(BARE_URL_RE)) {
		push(match[0]);
	}

	return links;
}
