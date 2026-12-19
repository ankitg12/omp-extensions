import { describe, expect, test } from "bun:test";
import { cleanUrl, extractLinks, findRawArtifactId, linkifyOutput } from "./extract";

describe("cleanUrl", () => {
	test("strips trailing markdown and sentence punctuation", () => {
		expect(cleanUrl("https://example.com/a/b),.")).toBe("https://example.com/a/b");
		expect(cleanUrl("https://amd.enterprise.slack.com/archives/GL9NAEN9K/p1730736581362529)")).toBe(
			"https://amd.enterprise.slack.com/archives/GL9NAEN9K/p1730736581362529",
		);
	});
});

describe("extractLinks", () => {
	test("extracts Slack search cards with channel and sender labels", () => {
		const sample = [
			"# Search Results for: patent submit",
			"",
			"## Messages (2 results)",
			"### Result 1 of 2",
			"Channel: #india-systest (ID: GL9NAEN9K)",
			"From: Dilipan Janarthanan <Dilipan.Janarthanan@amd.com> (ID: U03NYJSU1L3)",
			"Time: 2024-11-04 21:39:41 IST",
			"Message_ts: 1730736581.362529",
			"Permalink: [link](https://amd.enterprise.slack.com/archives/GL9NAEN9K/p1730736581362529)",
			"Text: > hello",
			"---",
			"### Result 2 of 2",
			"Channel: #patents-help (ID: C08LHJRT9J6)",
			"From: Jane Doe <jane@amd.com> (ID: U01ABCDEF)",
			"Permalink: https://amd.enterprise.slack.com/archives/C08LHJRT9J6/p1754597431060289",
		].join("\n");

		expect(extractLinks(sample)).toEqual([
			{
				url: "https://amd.enterprise.slack.com/archives/GL9NAEN9K/p1730736581362529",
				label: "#india-systest · Dilipan",
			},
			{
				url: "https://amd.enterprise.slack.com/archives/C08LHJRT9J6/p1754597431060289",
				label: "#patents-help · Jane",
			},
		]);
	});

	test("extracts markdown and bare URLs without duplicates", () => {
		const sample = [
			"See [Patent Deck](https://amd.sharepoint.com/sites/patents/deck.pptx) for details.",
			"Raw mirror: https://amd.sharepoint.com/sites/patents/deck.pptx.",
			"Issue: https://github.com/stencil-hq/tern-sdk/issues/134.",
		].join("\n");

		expect(extractLinks(sample)).toEqual([
			{
				url: "https://amd.sharepoint.com/sites/patents/deck.pptx",
				label: "Patent Deck",
			},
			{
				url: "https://github.com/stencil-hq/tern-sdk/issues/134",
				label: "github.com/issues/134",
			},
		]);
	});

	test("recovers OMP 120-byte truncated Slack permalinks and drops truncated non-Slack URLs", () => {
		const sample = [
			"### Result 2 of 2",
			"Channel: #discuss-inference (ID: C07GK91P54L)",
			"From: Niko Nyrhila <Niko.Nyrhila@amd.com> (ID: U080UNTDL5C)",
			"Permalink: [link](https://amd.enterprise.slack.com/archives/C07GK91P54L/p1770378378533189?thread_ts=1770378378.533189…",
			"> <https://github.com/RegularJoe-CEO/flash-attention/blob/96e71060c2fa747b71de4827b010a878e7f76d66/benchmarks/bench…",
		].join("\n");
		expect(extractLinks(sample)).toEqual([
			{
				url: "https://amd.enterprise.slack.com/archives/C07GK91P54L/p1770378378533189",
				label: "#discuss-inference · Niko",
			},
		]);
	});

	test("returns empty array when no URLs are present", () => {
		expect(extractLinks("plain bash output without links")).toEqual([]);
	});
});

describe("linkifyOutput", () => {
	test("linkifies Markdown, Slack angle, truncated Slack permalink, and bare URLs inline", () => {
		const input = [
			"Permalink: [link](https://amd.enterprise.slack.com/archives/GL9NAEN9K/p1730736581362529)",
			"Permalink: [link](https://amd.enterprise.slack.com/archives/C07GK91P54L/p1770378378533189?thread_ts=1770378378.533189…",
			"> See <https://github.com/org/repo/blob/main/RESULTS.md|this> and https://example.com/doc.",
			"> Broken <https://github.com/org/repo/benchmarks/bench…",
		].join("\n");

		const { spans, linkCount } = linkifyOutput(input);
		expect(linkCount).toBe(4);
		expect(spans).toEqual([
			{ t: "Permalink: " },
			{
				t: "link",
				s: "accent underline",
				href: "https://amd.enterprise.slack.com/archives/GL9NAEN9K/p1730736581362529",
			},
			{ t: "\nPermalink: " },
			{
				t: "link",
				s: "accent underline",
				href: "https://amd.enterprise.slack.com/archives/C07GK91P54L/p1770378378533189",
			},
			{ t: "\n> See " },
			{
				t: "this",
				s: "accent underline",
				href: "https://github.com/org/repo/blob/main/RESULTS.md",
			},
			{ t: " and " },
			{
				t: "https://example.com/doc",
				s: "accent underline",
				href: "https://example.com/doc",
			},
			{ t: ".\n> Broken <https://github.com/org/repo/benchmarks/bench…" },
		]);
	});

	test("linkifies bare Slack angle links without a pipe label", () => {
		const url =
			"https://github.com/RegularJoe-CEO/flash-attention/blob/96e71060c2fa747b71de4827b010a878e7f76d66/benchmarks/benchmark_waller_comprehensive_v2.py#L161";
		const { spans, linkCount } = linkifyOutput(`> <${url}>`);
		expect(linkCount).toBe(1);
		expect(spans).toEqual([{ t: "> " }, { t: url, s: "accent underline", href: url }]);
	});

	test("linkifies local://, skill://, and omp:// URIs inline (resolving local:// to session file:// when present)", () => {
		const input = "Read local://68.log, skill://slack/SKILL.md, and omp://docs/extensions.md.";
		const { spans, linkCount } = linkifyOutput(input, {
			artifactsDir: "/sess/abc",
			exists: p => p === "/sess/abc/local/68.log",
		});
		expect(linkCount).toBe(3);
		expect(spans).toEqual([
			{ t: "Read " },
			{ t: "local://68.log", s: "accent underline", href: "file:///sess/abc/local/68.log" },
			{ t: ", " },
			{ t: "skill://slack/SKILL.md", s: "accent underline", href: "skill://slack/SKILL.md" },
			{ t: ", and " },
			{ t: "omp://docs/extensions.md", s: "accent underline", href: "omp://docs/extensions.md" },
			{ t: "." },
		]);
	});

	test("linkifies existing local file paths (~, /abs, ./rel, :line) and skips non-existent paths", () => {
		const existing = new Set(["/home/angaur/Notes/omp.md", "/tmp/report.txt", "/work/extract.ts"]);
		const input = "Open ~/Notes/omp.md:14, /tmp/report.txt, ./extract.ts:42:3, and /nope/missing.txt (foo/bar).";
		const { spans, linkCount } = linkifyOutput(input, {
			cwd: "/work",
			homeDir: "/home/angaur",
			exists: p => existing.has(p),
		});
		expect(linkCount).toBe(3);
		expect(spans).toEqual([
			{ t: "Open " },
			{ t: "~/Notes/omp.md:14", s: "accent underline", href: "file:///home/angaur/Notes/omp.md:14" },
			{ t: ", " },
			{ t: "/tmp/report.txt", s: "accent underline", href: "file:///tmp/report.txt" },
			{ t: ", " },
			{ t: "./extract.ts:42:3", s: "accent underline", href: "file:///work/extract.ts:42:3" },
			{ t: ", and /nope/missing.txt (foo/bar)." },
		]);
	});

	test("linkifies GitHub owner/repo#N and configured Jira keys while skipping unknown prefixes", () => {
		const input = "Tracked in can1357/oh-my-pi#23477, PROJ-421, and UNKNOWN-99.";
		const { spans, linkCount } = linkifyOutput(input, {
			jiraBases: { PROJ: "https://example.atlassian.net/browse/" },
		});
		expect(linkCount).toBe(2);
		expect(spans).toEqual([
			{ t: "Tracked in " },
			{
				t: "can1357/oh-my-pi#23477",
				s: "accent underline",
				href: "https://github.com/can1357/oh-my-pi/issues/23477",
			},
			{ t: ", " },
			{
				t: "PROJ-421",
				s: "accent underline",
				href: "https://example.atlassian.net/browse/PROJ-421",
			},
			{ t: ", and UNKNOWN-99." },
		]);
	});

	test("returns linkCount 0 for plain text without URLs", () => {
		const res = linkifyOutput("just stdout\nline 2");
		expect(res.linkCount).toBe(0);
		expect(res.spans).toEqual([{ t: "just stdout\nline 2" }]);
	});
});

describe("findRawArtifactId", () => {
	test("prefers pre-column-truncation local://N.log:raw spill over post-truncation elision spill", () => {
		const notice =
			"[Showing lines 1-15 and 41-55 of 55; 25 middle lines (1.4KB) elided. Read local://59.log for full output. Some lines truncated to 120 bytes. Use local://58.log:raw:21-21 to read line 21 whole]";
		expect(findRawArtifactId(notice)).toBe("58");
	});

	test("falls back to Read local://N.log when only line elision occurred", () => {
		const notice = "[Showing lines 1-15 and 41-55 of 55; Read local://59.log for full output.]";
		expect(findRawArtifactId(notice)).toBe("59");
	});

	test("returns undefined when no spill notice is present", () => {
		expect(findRawArtifactId("normal output")).toBeUndefined();
	});
});
