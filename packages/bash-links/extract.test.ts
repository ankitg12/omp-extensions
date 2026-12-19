import { describe, expect, test } from "bun:test";
import { cleanUrl, extractLinks } from "./extract";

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
