import * as fs from "node:fs/promises";
import * as path from "node:path";

export const RAW_DETAILS_KEY = "__bashLinksRaw";
export const DEFAULT_MAX_RAW_CAPTURE_BYTES = 32_768;

// OMP writes two kinds of spill notices into truncated tool output:
// 1. Pre-column-truncation raw spill: "Use local://58.log:raw:21-21 to read line 21 whole"
// 2. Elision/byte-cap full spill:     "Read local://59.log for full output"
// Prefer (1) because it predates both 120-byte column truncation and line elision.
const RAW_COL_SPILL_RE = /\bUse local:\/\/(\d+)\.log:raw:/;
const FULL_SPILL_RE = /\b(?:Read|Full output:?)\s+local:\/\/(\d+)\.log\b/;

export interface SpillSessionManagerLike {
	getArtifactsDir?: () => string | null | undefined;
	getSessionFile?: () => string | undefined;
}

export interface TextContentPart {
	readonly type?: string;
	readonly text?: string;
}

export function findRawArtifactId(text: string): string | undefined {
	const colMatch = text.match(RAW_COL_SPILL_RE);
	if (colMatch?.[1]) return colMatch[1];
	const fullMatch = text.match(FULL_SPILL_RE);
	if (fullMatch?.[1]) return fullMatch[1];
	return undefined;
}

export function resolveArtifactsDir(sessionManager: SpillSessionManagerLike | undefined): string | undefined {
	if (!sessionManager) return undefined;
	const direct = sessionManager.getArtifactsDir?.();
	if (direct) return direct;
	const sessionFile = sessionManager.getSessionFile?.();
	return sessionFile?.endsWith(".jsonl") ? sessionFile.slice(0, -".jsonl".length) : undefined;
}

export async function readSpillArtifact(
	artifactId: string,
	artifactsDir: string | null | undefined,
	maxBytes = DEFAULT_MAX_RAW_CAPTURE_BYTES,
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
			if (stat.size > 0 && stat.size <= maxBytes) {
				return await fs.readFile(artifactPath, "utf8");
			}
		} catch {
			// try next candidate
		}
	}
	return undefined;
}

export function textFromToolContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const chunks: string[] = [];
	for (const part of content) {
		if (part && typeof part === "object" && "type" in part && (part as TextContentPart).type === "text") {
			const text = (part as TextContentPart).text;
			if (typeof text === "string" && text.length > 0) chunks.push(text);
		}
	}
	return chunks.join("\n");
}

export function rawTextFromDetails(details: unknown): string | undefined {
	if (
		details &&
		typeof details === "object" &&
		RAW_DETAILS_KEY in details &&
		typeof (details as Record<string, unknown>)[RAW_DETAILS_KEY] === "string"
	) {
		return (details as Record<string, unknown>)[RAW_DETAILS_KEY] as string;
	}
	return undefined;
}

/**
 * Resolves any pre-truncation `local/<id>.log` spill for a delegated built-in tool result
 * and stashes the raw text onto UI-only `result.details` (never sent to the LLM).
 * Pair with `mergeCallAndResult: true` on `pi.registerTool` when shadowing built-in tools
 * like `bash` or `eval` whose native presenters merge call + result.
 */
export async function attachRawSpillDetails<T extends { readonly content: unknown; readonly details?: unknown }>(
	native: T,
	sessionManager: SpillSessionManagerLike | undefined,
	shouldCapture: (rawText: string) => boolean,
	maxBytes = DEFAULT_MAX_RAW_CAPTURE_BYTES,
): Promise<{ readonly result: T; readonly artifactsDir: string | undefined }> {
	const contentText = textFromToolContent(native.content);
	const spillId = findRawArtifactId(contentText);
	const artifactsDir = resolveArtifactsDir(sessionManager);
	const spillText = spillId ? await readSpillArtifact(spillId, artifactsDir, maxBytes) : undefined;
	const rawText = spillText ?? contentText;

	if (rawText && rawText.length <= maxBytes && shouldCapture(rawText)) {
		const baseDetails =
			native.details && typeof native.details === "object"
				? (native.details as Record<string, unknown>)
				: {};
		return {
			result: {
				...native,
				details: { ...baseDetails, [RAW_DETAILS_KEY]: rawText },
			},
			artifactsDir,
		};
	}

	return { result: native, artifactsDir };
}
