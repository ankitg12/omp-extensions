import { Environment } from "@marcbachmann/cel-js";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { EPOCH_SHAPE, emptyStats, pruneBeforeCut, type ElideShape } from "../model-switch-prune-omp/prune.ts";
import { isEffortOnly, type CompiledRule } from "./config.ts";
import { isRecord } from "./guards.ts";

export const ENTRY_TYPE = "session-governor";
export const LEGACY_ENTRY_TYPE = "model-shift";

/** Values exposed to rule and nudge expressions. Integers are BigInt per CEL `int`. */
export interface RuleVars {
	cost: number;
	tokens: bigint;
	context_window: bigint;
	context_pct: number;
	turns: bigint;
	elapsed_min: number;
	model: string;
	agent: string;
	afk: boolean;
	turns_since_prune: bigint;
	prunable: bigint;
	shakeable: bigint;
	blocked_streak: bigint;
	stall_streak: bigint;
	attempts_on_goal: bigint;
	quiet_tool_calls: bigint;
	turns_since_suggestion: bigint;
	mins_since_suggestion: number;
	turns_since_retro: bigint;
	mins_since_retro: number;
	mins_since_nudge: number;
	/** Tool results flagged as errors in the current run. */
	run_tool_errors: bigint;
	/** User prompts since each nudge last fired (all prompts if never), keyed by name. */
	turns_since: Record<string, bigint>;
	/** Minutes since each nudge last fired (since session start if never), keyed by name. */
	since_min: Record<string, number>;
	/** Tool calls since each nudge last fired (since session start if never), keyed by name. */
	calls_since: Record<string, bigint>;
}

export interface ShiftState {
	/** One-shot rules that have already fired (or been skipped for unknown target). */
	fired: Set<string>;
	/** Currently applied `revert: true` rule, if any. */
	applied?: { rule: string; from: string; effort?: string };
	/** Manual model change detected -> model rules stay inert until `/governor reset`. */
	paused: boolean;
	/** Last model this extension switched to, to distinguish our own switches from the user's. */
	lastProgrammatic?: string;
	/** Manual effort change detected -> effort-only rules stay inert until `/governor reset`. */
	effortPaused?: boolean;
	/** Last effort this extension set, to distinguish our own changes from the user's. */
	lastEffort?: string;
	/** Active epoch cut: tool outputs in messages strictly before `cutTs` are elided on the wire. */
	cut?: { rule: string; cutTs: number };
}

export type Decision =
	| { kind: "none" }
	| { kind: "switch"; rule: CompiledRule }
	| { kind: "revert"; rule: string; to: string }
	| { kind: "error"; rule: CompiledRule; message: string };

/**
 * The effort the user (or this extension) *selected*, not the level OMP resolved it to.
 * With `auto`, OMP re-resolves the level per prompt, so the resolved level is not stable.
 * OMP records the selector as `configured` on each `thinking_level_change` entry.
 */
export function configuredEffort(entries: readonly unknown[]): string | undefined {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (!isRecord(e) || e.type !== "thinking_level_change") continue;
		return typeof e.configured === "string" ? e.configured : undefined;
	}
	return undefined;
}

export const VARIABLES: ReadonlyArray<[keyof RuleVars, string, string]> = [
	["cost", "double", "Session spend in USD (assistant + task subagent usage)"],
	["tokens", "int", "Current context tokens"],
	["context_window", "int", "Current model context window"],
	["context_pct", "double", "Context used, 0-100"],
	["turns", "int", "User prompts so far in this branch"],
	["elapsed_min", "double", "Minutes since the first session entry"],
	["model", "string", "Current model as provider/id"],
	["agent", "string", "Agent kind: main | sub"],
	["afk", "bool", "AFK mode engaged (agent-afk-omp `afk:changed`)"],
	["turns_since_prune", "int", "User prompts since the last epoch cut (all prompts if none)"],
	[
		"prunable",
		"int",
		"Est. tokens a prune now would free (chars/4 of tool results before this exchange, beyond the current cut)",
	],
	[
		"shakeable",
		"int",
		"Tokens OMP's aggressive /shake would free now (OMP's own region finder + tokenizer; same number as shake-meter)",
	],
	["blocked_streak", "int", "Agent `progress` reports of `blocked` in a row (reset by progress/done)"],
	["stall_streak", "int", "Consecutive stream-watchdog kills at the branch end (idle or first-event); pairs with stall-auto-retry-omp"],
	["attempts_on_goal", "int", "Agent `progress` reports since the last `done`, any status"],
	["quiet_tool_calls", "int", "Tool calls since the last non-empty assistant text in this run or a suggestion"],
	["turns_since_suggestion", "int", "User prompts since any suggestion last fired (all prompts if none)"],
	["mins_since_suggestion", "double", "Minutes since any suggestion last fired (since session start if none)"],
	["turns_since_retro", "int", "User prompts since any retro last fired (all prompts if none)"],
	["mins_since_retro", "double", "Minutes since any retro last fired (since session start if none)"],
	["mins_since_nudge", "double", "Minutes since any retro or suggestion last fired (since session start if none)"],
	["run_tool_errors", "int", "Tool results flagged as errors in the current run (reset when a run starts)"],
	["turns_since", "map<string, int>", 'User prompts since each named retro/suggestion fired, e.g. `turns_since["guide"] >= 3`'],
	["since_min", "map<string, double>", 'Minutes since each named retro/suggestion fired, e.g. `since_min["pulse"] >= 5.0`'],
	["calls_since", "map<string, int>", 'Tool calls since each named retro/suggestion fired, e.g. `calls_since["pulse"] >= 30`'],
];

export function createEnvironment(): Environment {
	let env = new Environment();
	for (const [name, type, description] of VARIABLES) env = env.registerVariable(name, type, { description });
	return env;
}

function evaluateRule(
	env: Environment,
	rule: CompiledRule,
	vars: RuleVars,
): { ok: true; value: boolean } | { ok: false; message: string } {
	try {
		return { ok: true, value: env.evaluate(rule.when, vars as unknown as Record<string, unknown>) === true };
	} catch (err) {
		return { ok: false, message: err instanceof Error ? err.message.split("\n")[0] : String(err) };
	}
}

/**
 * While a revert rule is applied, only that rule is considered: when its expression turns false
 * (or errors, or the rule was removed from config) the previous model is restored. Otherwise the
 * first not-yet-fired rule whose expression is true switches. Runtime errors are reported, never thrown.
 */
export function decide(env: Environment, rules: CompiledRule[], vars: RuleVars, state: ShiftState): Decision {
	if (state.applied && !state.paused) {
		const rule = rules.find(r => r.name === state.applied?.rule);
		const result = rule ? evaluateRule(env, rule, vars) : { ok: true as const, value: false };
		if (result.ok && result.value) return { kind: "none" };
		return { kind: "revert", rule: state.applied.rule, to: state.applied.from };
	}
	for (const rule of rules) {
		if (state.fired.has(rule.name)) continue;
		if (state.effortPaused && isEffortOnly(rule)) continue;
		if (state.paused && rule.use !== undefined) continue;
		const result = evaluateRule(env, rule, vars);
		if (!result.ok) return { kind: "error", rule, message: result.message };
		if (result.value) return { kind: "switch", rule };
	}
	return { kind: "none" };
}

function usageCost(usage: unknown): number {
	if (!isRecord(usage) || !isRecord(usage.cost)) return 0;
	const total = usage.cost.total;
	return typeof total === "number" && Number.isFinite(total) ? total : 0;
}

/** Same accounting as agent-cost-guard-omp: assistant usage plus `task` subagent usage. */
export function branchCost(branch: readonly unknown[]): number {
	let spent = 0;
	for (const entry of branch) {
		if (!isRecord(entry) || entry.type !== "message" || !isRecord(entry.message)) continue;
		const m = entry.message;
		if (m.role === "assistant") spent += usageCost(m.usage);
		if (m.role === "toolResult" && m.toolName === "task" && isRecord(m.details)) spent += usageCost(m.details.usage);
	}
	return spent;
}

/**
 * Estimated tokens a cut at `candidateCutTs` would free beyond what `currentCutTs` already frees.
 * Same elision as the `context` hook, so the number is what `prune: true` would save on the wire.
 * chars/4, like `/governor`'s saved-tokens line: an estimate, not a tokenizer count.
 */
export function prunableTokens(
	messages: readonly AgentMessage[],
	candidateCutTs: number | undefined,
	currentCutTs: number | undefined,
	shape: ElideShape = EPOCH_SHAPE,
): number {
	if (candidateCutTs === undefined || (currentCutTs !== undefined && candidateCutTs <= currentCutTs)) return 0;
	const saved = (cutTs: number | undefined): number => {
		if (cutTs === undefined) return 0;
		const s = emptyStats();
		pruneBeforeCut(messages as AgentMessage[], cutTs, shape, s);
		return s.charsBefore - s.charsAfter;
	};
	return Math.max(0, Math.round((saved(candidateCutTs) - saved(currentCutTs)) / 4));
}

/** Timestamps of user prompts in branch order. */
export function userTimestamps(branch: readonly unknown[]): number[] {
	const out: number[] = [];
	for (const e of branch) {
		if (!isRecord(e) || e.type !== "message" || !isRecord(e.message) || e.message.role !== "user") continue;
		out.push(typeof e.message.timestamp === "number" ? e.message.timestamp : Number.NaN);
	}
	return out;
}

export function branchTurns(branch: readonly unknown[]): number {
	return userTimestamps(branch).length;
}

export function firstTimestamp(entries: readonly unknown[]): number | undefined {
	for (const e of entries) {
		if (!isRecord(e)) continue;
		const t =
			typeof e.timestamp === "string"
				? Date.parse(e.timestamp)
				: typeof e.timestamp === "number"
					? e.timestamp
					: Number.NaN;
		if (Number.isFinite(t)) return t;
	}
	return undefined;
}

/** Rebuild fired/paused/cut state from persisted governor (and legacy model-shift) entries (resume support). */
export function restoreState(entries: readonly unknown[]): ShiftState {
	const state: ShiftState = { fired: new Set(), paused: false };
	for (const e of entries) {
		if (
			!isRecord(e) ||
			e.type !== "custom" ||
			(e.customType !== ENTRY_TYPE && e.customType !== LEGACY_ENTRY_TYPE) ||
			!isRecord(e.data)
		) {
			continue;
		}
		const d = e.data;
		const rule = typeof d.rule === "string" ? d.rule : undefined;
		if (d.event === "skipped" && rule) state.fired.add(rule);
		if (d.event === "switched" && rule) {
			if (d.revert === true && typeof d.from === "string") {
				state.applied = { rule, from: d.from, effort: typeof d.previousEffort === "string" ? d.previousEffort : undefined };
			} else state.fired.add(rule);
			if (typeof d.to === "string") state.lastProgrammatic = d.to;
			if (typeof d.effortSet === "string") state.lastEffort = d.effortSet;
		}
		if (d.event === "effort" && rule) {
			state.fired.add(rule);
			if (typeof d.effortSet === "string") state.lastEffort = d.effortSet;
		}
		if (d.event === "effort-paused") state.effortPaused = true;
		if (d.event === "pruned" && rule && typeof d.cutTs === "number") {
			state.cut = { rule, cutTs: d.cutTs };
			if (d.repeat !== true) state.fired.add(rule);
		}
		if (d.event === "reverted" || d.event === "after-compaction") {
			state.applied = undefined;
			if (typeof d.to === "string") state.lastProgrammatic = d.to;
		}
		if (d.event === "paused") state.paused = true;
		// `reset` re-arms rules; the latched cut stays, because un-pruning would also cost a cold cache.
		if (d.event === "reset") {
			state.fired.clear();
			state.paused = false;
			state.applied = undefined;
			state.lastProgrammatic = undefined;
			state.lastEffort = undefined;
			state.effortPaused = false;
		}
	}
	return state;
}

export const modelKey = (m: { provider: string; id: string } | undefined): string => (m ? `${m.provider}/${m.id}` : "");
