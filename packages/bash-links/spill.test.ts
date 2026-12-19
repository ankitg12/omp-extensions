import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	RAW_DETAILS_KEY,
	attachRawSpillDetails,
	findRawArtifactId,
	rawTextFromDetails,
	readSpillArtifact,
	resolveArtifactsDir,
	textFromToolContent,
} from "./spill";

describe("spill primitive", () => {
	test("prefers pre-column-truncation spill id over full spill id", () => {
		const notice = [
			"truncated line…",
			"[1 line truncated. Use local://58.log:raw:1-1 to read line 1 whole]",
			"Read local://59.log for full output",
		].join("\n");
		expect(findRawArtifactId(notice)).toBe("58");
	});

	test("falls back to full spill id when no raw-column spill exists", () => {
		expect(findRawArtifactId("Read local://61.log for full output")).toBe("61");
		expect(findRawArtifactId("plain stdout")).toBeUndefined();
	});

	test("resolves artifacts dir from getArtifactsDir or .jsonl session path", () => {
		expect(resolveArtifactsDir({ getArtifactsDir: () => "/tmp/art" })).toBe("/tmp/art");
		expect(resolveArtifactsDir({ getSessionFile: () => "/tmp/sessions/abc.jsonl" })).toBe(
			"/tmp/sessions/abc",
		);
	});

	test("attachRawSpillDetails reads local/<id>.log and stashes UI-only raw text", async () => {
		const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "bash-links-spill-"));
		try {
			await fs.mkdir(path.join(tmpDir, "local"), { recursive: true });
			const fullStdout = "See https://example.com/very/long/path/that/was/column/truncated";
			await fs.writeFile(path.join(tmpDir, "local", "42.log"), fullStdout, "utf8");

			const native = {
				content: [{ type: "text", text: "See https://example.com/…\nUse local://42.log:raw:1-1" }],
				details: { exitCode: 0 },
			};

			const { result, artifactsDir } = await attachRawSpillDetails(
				native,
				{ getArtifactsDir: () => tmpDir },
				text => text.includes("https://"),
			);

			expect(artifactsDir).toBe(tmpDir);
			expect(rawTextFromDetails(result.details)).toBe(fullStdout);
			expect((result.details as Record<string, unknown>).exitCode).toBe(0);
			expect((result.details as Record<string, unknown>)[RAW_DETAILS_KEY]).toBe(fullStdout);
			expect(textFromToolContent(result.content)).toContain("local://42.log");
			expect(await readSpillArtifact("42", tmpDir)).toBe(fullStdout);
		} finally {
			await fs.rm(tmpDir, { recursive: true, force: true });
		}
	});
});
