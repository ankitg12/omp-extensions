export interface ExtractedLink {
	readonly url: string;
	readonly label: string;
}

export interface LinkSpan {
	readonly t: string;
	readonly s?: string;
	readonly href?: string;
}

export interface LinkifiedOutput {
	readonly spans: readonly LinkSpan[];
	readonly linkCount: number;
}

export { findRawArtifactId } from "./spill";

export interface LinkifyOptions {
	readonly cwd?: string;
	readonly homeDir?: string;
	readonly artifactsDir?: string;
	readonly exists?: (filePath: string) => boolean;
	readonly jiraBases?: Readonly<Record<string, string>>;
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

// Priority order:
// 1. Markdown link: [label](https://...) or OMP 120-byte truncated [label](https://...…
// 2. Slack angle link: <https://...|label> or <https://...>
// 3. Bare http(s) URL (optionally truncated with …)
// 4. OMP/Tern scheme URI: local://..., skill://..., omp://...
// 5. Local file path: ~/..., /abs/..., or ./rel/... (with optional :line[:col]), verified via options.exists
// 6. GitHub issue/PR ref: owner/repo#123
// 7. Jira issue key: PREFIX-123 (only when PREFIX exists in options.jiraBases)
const INLINE_LINK_RE =
	/\[([^\]\n]+)\]\((https?:\/\/[^\s)…]+)(…|\))|<(https?:\/\/[^>\s|…]+)(?:…|\|([^>\n]+))?>|(https?:\/\/[^\s<>()[\]"']+)|((?:local|skill|omp):\/\/[^\s<>()[\]"'`]+)|((?:(?<=^|[\s"'`(\[:=,])(?:~\/|\/|\.\/)[^\s<>()[\]"'`]+))|((?:(?<=^|[\s"'`(\[:=,])[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b))|((?:(?<=^|[\s"'`(\[:=,])[A-Z][A-Z0-9]{1,9}-\d+\b))/gm;

function splitTrailingPunctuation(raw: string): { readonly core: string; readonly trailing: string } {
	let core = raw;
	while (core.length > 0 && /[.,;:!?)]$/.test(core)) {
		core = core.slice(0, -1);
	}
	return { core, trailing: raw.slice(core.length) };
}

function resolveLocalFileHref(rawToken: string, options?: LinkifyOptions): { readonly core: string; readonly trailing: string; readonly href: string } | undefined {
	if (!options?.exists) return undefined;
	const { core, trailing } = splitTrailingPunctuation(rawToken);
	if (core.length < 3 || core.includes("://")) return undefined;

	// Strip optional :line or :line:col suffix for existence check, but preserve it on the file:// href.
	const locMatch = core.match(/^(.*?)(:\d+(?::\d+)?)?$/);
	const basePath = locMatch?.[1] ?? core;
	const locSuffix = locMatch?.[2] ?? "";
	if (!basePath || basePath === "/" || basePath === "~/" || basePath === "./") return undefined;

	let absPath = basePath;
	if (basePath.startsWith("~/")) {
		if (!options.homeDir) return undefined;
		absPath = `${options.homeDir.replace(/\/$/, "")}/${basePath.slice(2)}`;
	} else if (basePath.startsWith("./")) {
		if (!options.cwd) return undefined;
		absPath = `${options.cwd.replace(/\/$/, "")}/${basePath.slice(2)}`;
	}

	if (!options.exists(absPath)) return undefined;
	const encoded = absPath
		.split("/")
		.map(seg => encodeURIComponent(seg))
		.join("/");
	return { core, trailing, href: `file://${encoded}${locSuffix}` };
}

export function linkifyOutput(text: string, options?: LinkifyOptions): LinkifiedOutput {
	if (!text) return { spans: [], linkCount: 0 };

	const spans: LinkSpan[] = [];
	let linkCount = 0;
	let cursor = 0;

	const pushPlain = (chunk: string): void => {
		if (!chunk) return;
		const prev = spans[spans.length - 1];
		if (prev && prev.s === undefined && prev.href === undefined) {
			spans[spans.length - 1] = { t: prev.t + chunk };
		} else {
			spans.push({ t: chunk });
		}
	};

	const pushLink = (label: string, url: string): void => {
		spans.push({ t: label, s: "accent underline", href: url });
		linkCount += 1;
	};

	for (const match of text.matchAll(INLINE_LINK_RE)) {
		const idx = match.index ?? 0;
		const full = match[0];
		if (idx > cursor) pushPlain(text.slice(cursor, idx));

		const mdLabel = match[1];
		const mdUrl = match[2];
		const mdEnd = match[3];
		const slackUrl = match[4];
		const slackLabel = match[5];
		const bareRaw = match[6];
		const schemeRaw = match[7];
		const fileRaw = match[8];
		const ghRefRaw = match[9];
		const jiraKeyRaw = match[10];

		if (mdLabel !== undefined && mdUrl !== undefined) {
			const truncated = mdEnd === "…";
			const resolved = truncated ? normalizeTruncatedSlackUrl(mdUrl, true) : cleanUrl(mdUrl);
			if (resolved && !resolved.includes("…")) {
				pushLink(mdLabel, resolved);
			} else {
				pushPlain(full);
			}
		} else if (slackUrl !== undefined) {
			const truncated = full.includes("…");
			const resolved = truncated ? normalizeTruncatedSlackUrl(slackUrl, true) : cleanUrl(slackUrl);
			if (resolved && !resolved.includes("…")) {
				pushLink(slackLabel?.trim() || resolved, resolved);
			} else {
				pushPlain(full);
			}
		} else if (bareRaw !== undefined) {
			const truncated = bareRaw.endsWith("…");
			const rawNoEllipsis = truncated ? bareRaw.slice(0, -1) : bareRaw;
			const resolved = truncated ? normalizeTruncatedSlackUrl(rawNoEllipsis, true) : cleanUrl(bareRaw);
			if (resolved && !resolved.includes("…") && resolved.length > 10) {
				const trailing = !truncated && bareRaw.startsWith(resolved) ? bareRaw.slice(resolved.length) : "";
				pushLink(resolved, resolved);
				if (trailing) pushPlain(trailing);
			} else {
				pushPlain(full);
			}
		} else if (schemeRaw !== undefined) {
			const { core, trailing } = splitTrailingPunctuation(schemeRaw);
			if (core.length > 8 && !core.includes("…")) {
				let href = core;
				if (core.startsWith("local://") && options?.artifactsDir && options.exists) {
					const rest = core.slice("local://".length).split(":")[0] ?? "";
					const base = options.artifactsDir.replace(/\/$/, "");
					const candidate = `${base}/local/${rest}`;
					if (rest && options.exists(candidate)) {
						href = `file://${candidate.split("/").map(seg => encodeURIComponent(seg)).join("/")}`;
					}
				}
				pushLink(core, href);
				if (trailing) pushPlain(trailing);
			} else {
				pushPlain(full);
			}
		} else if (fileRaw !== undefined) {
			const resolvedFile = resolveLocalFileHref(fileRaw, options);
			if (resolvedFile) {
				pushLink(resolvedFile.core, resolvedFile.href);
				if (resolvedFile.trailing) pushPlain(resolvedFile.trailing);
			} else {
				pushPlain(full);
			}
		} else if (ghRefRaw !== undefined) {
			const hashIdx = ghRefRaw.lastIndexOf("#");
			const repoSlug = ghRefRaw.slice(0, hashIdx);
			const issueNum = ghRefRaw.slice(hashIdx + 1);
			pushLink(ghRefRaw, `https://github.com/${repoSlug}/issues/${issueNum}`);
		} else if (jiraKeyRaw !== undefined) {
			const prefix = jiraKeyRaw.slice(0, jiraKeyRaw.indexOf("-"));
			const base = options?.jiraBases?.[prefix];
			if (base) {
				const sep = base.endsWith("/") ? "" : "/";
				pushLink(jiraKeyRaw, `${base}${sep}${jiraKeyRaw}`);
			} else {
				pushPlain(full);
			}
		} else {
			pushPlain(full);
		}

		cursor = idx + full.length;
	}

	if (cursor < text.length) pushPlain(text.slice(cursor));
	return { spans, linkCount };
}

