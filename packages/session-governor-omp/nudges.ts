import type { Environment } from "@marcbachmann/cel-js";
import type { RetroConfig, SuggestionConfig } from "./config.ts";
import type { RuleVars } from "./policy.ts";

export const RETRO_CHANNEL = "retro:fire";
export const MARK_CHANNEL = "governor:mark";

export const BUILTIN_MARKS = ["suggestion", "retro", "nudge", "prune", "compaction", "model-switch"] as const;

interface MarkRecord {
	at: number;
	calls: number;
	turns: number;
}

export type NudgeVars = Pick<
	RuleVars,
	| "quiet_tool_calls"
	| "run_tool_errors"
	| "mins_since_suggestion"
	| "turns_since_suggestion"
	| "mins_since_retro"
	| "turns_since_retro"
	| "mins_since_nudge"
	| "since_min"
	| "calls_since"
	| "turns_since"
>;

/** Retro and NBW prompts are injected by extensions; they are not user turns. */
export function isAutomatedPrompt(prompt: unknown): boolean {
	if (typeof prompt !== "string") return false;
	const head = prompt.trimStart();
	return head.startsWith("<!-- session:") || head.startsWith("NBW #");
}

const MARK_KEY_RE = /\b(?:since_min|calls_since|turns_since)\[\s*["']([^"']+)["']\s*\]/g;

/** Collect every string key referenced in `since_min[...]`, `calls_since[...]`, or `turns_since[...]`. */
export function extractMarkerKeys(expressions: readonly string[]): string[] {
	const keys = new Set<string>();
	for (const expr of expressions) {
		for (const m of expr.matchAll(MARK_KEY_RE)) {
			if (m[1]) keys.add(m[1]);
		}
	}
	return [...keys];
}

/**
 * In-memory checkpoint/totem and nudge cadence tracker for one session.
 *
 * Any event — a retro, a suggestion, a rule firing, a prune cut, a compaction, or a custom
 * `governor:mark` event from another extension — can drop a named mark `{ at, calls, turns }`.
 * CEL expressions then query `since_min[name]`, `calls_since[name]`, and `turns_since[name]`
 * uniformly against any mark.
 */
export class NudgeTracker {
	quietToolCalls = 0;
	totalToolCalls = 0;
	runToolErrors = 0;

	private marks = new Map<string, MarkRecord>();
	private lastPicked = new Map<string, number>();

	reset(): void {
		this.quietToolCalls = 0;
		this.totalToolCalls = 0;
		this.runToolErrors = 0;
		this.marks.clear();
		this.lastPicked.clear();
	}

	onAgentStart(): void {
		this.quietToolCalls = 0;
		this.runToolErrors = 0;
	}

	onAssistantText(): void {
		this.quietToolCalls = 0;
	}

	onToolResult(isError: boolean): void {
		this.totalToolCalls += 1;
		this.quietToolCalls += 1;
		if (isError) this.runToolErrors += 1;
	}

	/** Drop a named checkpoint/totem at the current time, tool-call count, and turn count. */
	mark(name: string, turns: number, now: number): void {
		this.marks.set(name, { at: now, calls: this.totalToolCalls, turns });
	}

	vars(names: readonly string[], turns: number, sessionStart: number, now: number): NudgeVars {
		const since_min: Record<string, number> = {};
		const calls_since: Record<string, bigint> = {};
		const turns_since: Record<string, bigint> = {};
		const allNames = new Set<string>([...BUILTIN_MARKS, ...names, ...this.marks.keys()]);
		for (const name of allNames) {
			const m = this.marks.get(name);
			since_min[name] = Math.max(0, (now - (m?.at ?? sessionStart)) / 60_000);
			calls_since[name] = BigInt(Math.max(0, this.totalToolCalls - (m?.calls ?? 0)));
			turns_since[name] = BigInt(Math.max(0, turns - (m?.turns ?? 0)));
		}
		return {
			quiet_tool_calls: BigInt(this.quietToolCalls),
			run_tool_errors: BigInt(this.runToolErrors),
			mins_since_suggestion: since_min.suggestion,
			turns_since_suggestion: turns_since.suggestion,
			mins_since_retro: since_min.retro,
			turns_since_retro: turns_since.retro,
			mins_since_nudge: since_min.nudge,
			since_min,
			calls_since,
			turns_since,
		};
	}

	matchSuggestion(
		env: Environment,
		suggestions: readonly SuggestionConfig[],
		at: "tool" | "turn",
		vars: RuleVars,
		onError: (name: string, message: string) => void,
	): SuggestionConfig | undefined {
		for (const item of suggestions) {
			if ((item.at ?? "tool") !== at) continue;
			try {
				if (env.evaluate(item.when, vars as unknown as Record<string, unknown>) === true) return item;
			} catch (err) {
				onError(item.name, err instanceof Error ? err.message.split("\n")[0] : String(err));
			}
		}
		return undefined;
	}

	matchRetro(
		env: Environment,
		retros: readonly RetroConfig[],
		at: "tool" | "turn",
		vars: RuleVars,
		onError: (name: string, message: string) => void,
	): RetroConfig | undefined {
		for (const item of retros) {
			if ((item.at ?? "tool") !== at) continue;
			try {
				if (env.evaluate(item.when, vars as unknown as Record<string, unknown>) === true) return item;
			} catch (err) {
				onError(item.name, err instanceof Error ? err.message.split("\n")[0] : String(err));
			}
		}
		return undefined;
	}

	/** Render either a fixed `message` or a random item from `items` (avoiding immediate repeat), wrapped with `wrapWith`. */
	renderSuggestion(suggestion: SuggestionConfig, rand: () => number = Math.random): { text: string; picked?: string } {
		let base: string;
		let picked: string | undefined;
		if (suggestion.items && suggestion.items.length > 0) {
			const pool = suggestion.items;
			const prev = this.lastPicked.get(suggestion.name);
			let idx = Math.floor(rand() * pool.length);
			if (pool.length > 1 && idx === prev) {
				idx = (idx + 1 + Math.floor(rand() * (pool.length - 1))) % pool.length;
			}
			this.lastPicked.set(suggestion.name, idx);
			base = pool[idx];
			picked = base;
		} else {
			base = suggestion.message ?? "";
		}
		const text = suggestion.wrapWith ? suggestion.wrapWith.replaceAll("{item}", base) : base;
		return { text, picked };
	}

	recordSuggestionFire(name: string, turns: number, now: number): void {
		this.quietToolCalls = 0;
		this.mark(name, turns, now);
		this.mark("suggestion", turns, now);
		this.mark("nudge", turns, now);
	}

	recordRetroFire(name: string, turns: number, now: number): void {
		this.mark(name, turns, now);
		this.mark("retro", turns, now);
		this.mark("nudge", turns, now);
	}
}
