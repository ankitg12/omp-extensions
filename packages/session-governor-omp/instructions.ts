import { readFileSync } from "node:fs";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import type { ShiftConfig } from "./config.ts";
import { modelKey } from "./policy.ts";

export function wrapLine(text: string, maxWidth: number): string[] {
	if (maxWidth <= 4 || text.length <= maxWidth) return [text];
	const words = text.split(/\s+/);
	const out: string[] = [];
	let cur = "";
	for (const word of words) {
		if (!cur) cur = word;
		else if (cur.length + 1 + word.length <= maxWidth) cur += ` ${word}`;
		else {
			out.push(cur);
			cur = word;
		}
	}
	if (cur) out.push(cur);
	return out.length ? out : [""];
}

/** Register compact dimmed renderers for governor system instructions and turn-start suggestions. */
export function registerGovernorRenderers(pi: ExtensionAPI): void {
	const renderBlock = (header: string, content: string, width: number, theme: { fg: (c: string, s: string) => string }) => {
		const bar = theme.fg("dim", "│ ");
		const inner = Math.max(20, width - 2);
		const lines = [bar + theme.fg("muted", header)];
		for (const raw of content.split("\n")) {
			for (const chunk of wrapLine(raw, inner)) lines.push(bar + theme.fg("dim", chunk));
		}
		return lines;
	};

	pi.registerMessageRenderer?.("session-governor-instructions", (message, _opts, theme) => ({
		render(width: number): string[] {
			const content = typeof message.content === "string" ? message.content : "";
			return renderBlock("[session-governor → systemPrompt]", content, width, theme);
		},
		invalidate() {},
	}));

	pi.registerMessageRenderer?.("session-governor-suggestion", (message, _opts, theme) => ({
		render(width: number): string[] {
			const content = typeof message.content === "string" ? message.content : "";
			return renderBlock("[session-governor → agent]", content, width, theme);
		},
		invalidate() {},
	}));
}

export interface ModelInstructionsPatcher {
	patch(
		event: { systemPrompt: string | string[] },
		ctx: { model?: { provider: string; id: string }; ui: { notify: (msg: string, level: "info" | "warning" | "error") => void } },
	): { systemPrompt: string | string[] } | undefined;
}

/**
 * Appends per-model markdown instructions to the system prompt on every turn, re-reading the file
 * from disk so edits take effect without restarting OMP.
 */
export function createModelInstructionsPatcher(
	getConfig: () => ShiftConfig | undefined,
	log: (event: string, data: Record<string, unknown>) => void,
): ModelInstructionsPatcher {
	return {
		patch(event, ctx) {
			const config = getConfig();
			const model = modelKey(ctx.model);
			const path = config?.modelInstructions[model];
			if (!path) return undefined;
			try {
				const text = readFileSync(path, "utf8");
				if (!text.trim()) throw new Error("file is empty");
				const instruction = `<model-instructions model=${JSON.stringify(model)}>\n${text.trim()}\n</model-instructions>`;
				const base = event.systemPrompt;
				return { systemPrompt: Array.isArray(base) ? [...base, instruction] : `${base}\n\n${instruction}` };
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				log("model-instructions-error", { model, path, message });
				ctx.ui.notify(`[governor] Model instructions unavailable for ${model}: ${path}: ${message}`, "warning");
				return undefined;
			}
		},
	};
}
