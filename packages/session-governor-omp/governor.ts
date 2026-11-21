/**
 * session-governor-omp — one CEL policy engine for the session: switch model, set effort,
 * prune context, schedule retros, and deliver contextual/reflective suggestions.
 *
 * Modules:
 *   config.ts       YAML schema, validation (`rules`, `retros`, `suggestions`), CEL type-checking
 *   policy.ts       CEL variables, `decide()`, session metric readers, persisted state restore
 *   nudges.ts       `retros:` and `suggestions:` cadence tracking, random pool picker
 *   instructions.ts per-model system prompt injection and compact transcript renderers
 *   governor.ts     OMP extension hook wiring and `/governor` command
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { progressReports, progressStats } from "../agent-progress-tool-omp/progress.ts";
import { emptyStats, type PruneStats, pruneBeforeCut } from "../model-switch-prune-omp/prune.ts";
import { loadShakeCore, previewShake } from "../shake-meter-omp/preview";
import {
	AGGRESSIVE_EPOCH_SHAPE,
	type CompiledRule,
	DEFAULT_CONFIG_PATH,
	DEFAULT_LOG_PATH,
	type RetroConfig,
	type RuleConfig,
	type ShiftConfig,
	type SuggestionConfig,
	compileNudges,
	compileRules,
	isEffortOnly,
	isPruneOnly,
	loadConfig,
} from "./config.ts";
import { isRecord } from "./guards.ts";
import { createModelInstructionsPatcher, registerGovernorRenderers } from "./instructions.ts";
import { MARK_CHANNEL, NudgeTracker, RETRO_CHANNEL, extractMarkerKeys, isAutomatedPrompt } from "./nudges.ts";
import {
	type Decision,
	ENTRY_TYPE,
	LEGACY_ENTRY_TYPE,
	type RuleVars,
	type ShiftState,
	VARIABLES,
	branchCost,
	branchTurns,
	configuredEffort,
	createEnvironment,
	decide,
	firstTimestamp,
	modelKey,
	prunableTokens,
	restoreState,
	userTimestamps,
} from "./policy.ts";

export {
	AGGRESSIVE_EPOCH_SHAPE,
	DEFAULT_CONFIG_PATH,
	DEFAULT_LOG_PATH,
	ENTRY_TYPE,
	LEGACY_ENTRY_TYPE,
	MARK_CHANNEL,
	NudgeTracker,
	RETRO_CHANNEL,
	VARIABLES,
	extractMarkerKeys,
	branchCost,
	branchTurns,
	compileNudges,
	compileRules,
	configuredEffort,
	createEnvironment,
	decide,
	firstTimestamp,
	isAutomatedPrompt,
	isEffortOnly,
	isPruneOnly,
	loadConfig,
	modelKey,
	prunableTokens,
	restoreState,
	userTimestamps,
	type CompiledRule,
	type Decision,
	type RetroConfig,
	type RuleConfig,
	type RuleVars,
	type ShiftConfig,
	type ShiftState,
	type SuggestionConfig,
};

const AFK_CHANNEL = "afk:changed";

type EvalCtx = Pick<ExtensionContext, "model" | "models" | "getContextUsage" | "isIdle" | "ui" | "agent"> & {
	sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch" | "getEntries">;
};

/** Both OMP stream watchdog abort messages: mid-stream idle and pre-first-event. */
export const STREAM_STALL_RE = /stream (stalled|timed out) while waiting for the (next|first) event/i;

/** Consecutive stall-killed assistant messages at the end of the wire. Any successful
 *  response or non-stall entry breaks the streak. Paired with stall-auto-retry-omp:
 *  it retries same-model stalls; a CEL rule on stall_streak escalates to another model. */
export function stallStreak(messages: AgentMessage[]): number {
	let streak = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const m = messages[i];
		if (m.role !== "assistant") break;
		if (m.stopReason === "error" && typeof m.errorMessage === "string" && STREAM_STALL_RE.test(m.errorMessage)) {
			streak++;
		} else {
			break;
		}
	}
	return streak;
}

export default function sessionGovernorExtension(pi: ExtensionAPI): void {
	const env = createEnvironment();
	const configPath = process.env.OMP_GOVERNOR_CONFIG || DEFAULT_CONFIG_PATH;
	const nudges = new NudgeTracker();

	let config: ShiftConfig | undefined;
	let rules: CompiledRule[] = [];
	let markerKeys: string[] = [];
	let loadError: string | undefined;
	let state: ShiftState = { fired: new Set(), paused: false };
	let startedAt = Date.now();
	let afk = false;
	let lastCtx: EvalCtx | undefined;
	let lastWire: AgentMessage[] = [];
	let lastPrune: (PruneStats & { model: string }) | undefined;
	let lastPruneKey = "";
	let lastObservedModel = "";
	let runActive = false;
	let compactionRunActive = false;
	let pendingCompaction: { id: string; method?: string } | undefined;
	let compactionSwitchedMidRun = false;
	let chain: Promise<void> = Promise.resolve();

	const log = (event: string, data: Record<string, unknown>) => {
		if (!config) return;
		try {
			mkdirSync(dirname(config.logPath), { recursive: true });
			appendFileSync(config.logPath, `${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
		} catch {}
	};

	const instructions = createModelInstructionsPatcher(() => config, log);
	registerGovernorRenderers(pi);

	const serialize = (label: string, fn: () => Promise<void>): Promise<void> => {
		const next = chain.then(fn, fn);
		chain = next.catch(err => log("internal-error", { label, error: err instanceof Error ? err.message : String(err) }));
		return next;
	};

	const record = (data: Record<string, unknown>) => {
		pi.appendEntry(ENTRY_TYPE, data);
		log(String(data.event ?? "entry"), data);
	};

	const reload = () => {
		loadError = undefined;
		rules = [];
		markerKeys = [];
		try {
			config = loadConfig(configPath);
			if (config) {
				rules = compileRules(env, config.rules);
				const nudgeErrors = compileNudges(env, config);
				if (nudgeErrors.length > 0) throw new Error(nudgeErrors[0]);
				markerKeys = [
					...new Set([
						...rules.map(r => r.name),
						...config.suggestions.map(s => s.name),
						...config.retros.map(r => r.name),
						...extractMarkerKeys([
							...rules.map(r => r.when),
							...config.suggestions.map(s => s.when),
							...config.retros.map(r => r.when),
						]),
					]),
				];
			}
		} catch (err) {
			config = undefined;
			loadError = err instanceof Error ? err.message : String(err);
		}
	};
	reload();

	function collectVars(ctx: EvalCtx, heavy = true): RuleVars {
		const branch = ctx.sessionManager?.getBranch?.() ?? [];
		const usage = ctx.getContextUsage();
		const model = ctx.model;
		const prompts = userTimestamps(branch).filter(Number.isFinite);
		const cutTs = state.cut?.cutTs;
		const candidateCut = prompts.at(-1);
		const progress = progressStats(progressReports(branch));
		const wire =
			lastWire.length > 0
				? lastWire
				: branch.flatMap(e => (e.type === "message" && e.message ? [e.message as AgentMessage] : []));
		const now = Date.now();
		const turns = branchTurns(branch);
		return {
			...nudges.vars(markerKeys, turns, startedAt, now),
			prunable: heavy ? BigInt(prunableTokens(wire, candidateCut, cutTs, config?.epochShape)) : 0n,
			shakeable: heavy ? BigInt(previewShake(branch, model).tokens) : 0n,
			blocked_streak: BigInt(progress.blocked_streak),
			attempts_on_goal: BigInt(progress.attempts_on_goal),
			turns_since_prune: BigInt(cutTs === undefined ? prompts.length : prompts.filter(t => t > cutTs).length),
			cost: branchCost(branch),
			tokens: BigInt(Math.round(usage?.tokens ?? 0)),
			context_window: BigInt(Math.round(usage?.contextWindow ?? model?.contextWindow ?? 0)),
			context_pct: usage?.percent ?? 0,
			turns: BigInt(turns),
			elapsed_min: (now - startedAt) / 60_000,
			model: modelKey(model),
			agent: ctx.agent?.kind ?? "main",
			afk,
			stall_streak: BigInt(stallStreak(wire)),
		};
	}

	const onSession = (reason: string, ctx: ExtensionContext) => {
		reload();
		const entries = ctx.sessionManager?.getEntries?.() ?? [];
		state = restoreState(entries);
		startedAt = firstTimestamp(entries) ?? Date.now();
		lastCtx = ctx as never;
		lastWire = [];
		lastPrune = undefined;
		lastPruneKey = "";
		lastObservedModel = modelKey(ctx.model);
		runActive = false;
		afk = false;
		nudges.reset();
		compactionRunActive = false;
		pendingCompaction = undefined;
		compactionSwitchedMidRun = false;
		log(reason, {
			configPath,
			rules: rules.length,
			retros: config?.retros.length ?? 0,
			suggestions: config?.suggestions.length ?? 0,
			fired: [...state.fired],
			paused: state.paused,
			cut: state.cut,
			loadError,
		});
		if (loadError) ctx.ui.notify(`[governor] Config rejected (engine disabled): ${loadError}`, "error");
	};

	pi.on("session_start", (_e, ctx) => {
		loadShakeCore().catch(() => {});
		onSession("session_start", ctx);
	});
	pi.on("session_switch", (_e, ctx) => onSession("session_switch", ctx));
	pi.on("agent_start", (_event, ctx) => {
		runActive = config?.enabled === true && config.agents.includes(ctx.agent?.kind ?? "main");
		compactionRunActive = true;
		nudges.onAgentStart();
	});
	pi.on("assistant_message", (event, ctx) => {
		if (!runActive || !config?.agents.includes(ctx.agent?.kind ?? "main")) return;
		const content = event.message?.content;
		if (Array.isArray(content) && content.some(b => isRecord(b) && b.type === "text" && typeof b.text === "string" && b.text.trim() !== "")) {
			nudges.onAssistantText();
		}
	});

	function fireRetro(retro: RetroConfig, ctx: EvalCtx): void {
		const turns = branchTurns(ctx.sessionManager?.getBranch?.() ?? []);
		nudges.recordRetroFire(retro.name, turns, Date.now());
		log("retro-fire", { name: retro.name, retro: retro.retro, at: retro.at ?? "tool", turns, totalToolCalls: nudges.totalToolCalls });
		pi.events.emit(RETRO_CHANNEL, { name: retro.retro, retro: retro.name });
	}

	function fireSuggestion(suggestion: SuggestionConfig, ctx: EvalCtx): string {
		const turns = branchTurns(ctx.sessionManager?.getBranch?.() ?? []);
		const { text, picked } = nudges.renderSuggestion(suggestion);
		nudges.recordSuggestionFire(suggestion.name, turns, Date.now());
		log("suggestion", {
			name: suggestion.name,
			at: suggestion.at ?? "tool",
			turns,
			totalToolCalls: nudges.totalToolCalls,
			...(picked ? { picked } : {}),
		});
		if ((suggestion.at ?? "tool") === "tool" && suggestion.display === true) {
			ctx.ui.notify(`[governor] ${text}`, "info");
		}
		return text;
	}

	pi.on("tool_result", (event, ctx) => {
		if (!runActive || !config?.enabled || !config.agents.includes(ctx.agent?.kind ?? "main")) return;
		nudges.onToolResult(Boolean(event.isError));
		if (config.retros.length === 0 && config.suggestions.length === 0) return;
		const evalCtx = ctx as unknown as EvalCtx;
		const vars = collectVars(evalCtx, false);

		const retro = nudges.matchRetro(env, config.retros, "tool", vars, (name, error) =>
			log("retro-error", { name, error }),
		);
		if (retro) fireRetro(retro, evalCtx);

		const suggestion = nudges.matchSuggestion(env, config.suggestions, "tool", vars, (name, error) =>
			log("suggestion-error", { name, error }),
		);
		if (!suggestion) return;
		return { additionalContext: fireSuggestion(suggestion, evalCtx) };
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!config?.enabled || (ctx.agent?.kind ?? "main") !== "main" || event.reason === "revive") return;
		const patch = instructions.patch(event as unknown as { systemPrompt: string | string[] }, ctx);
		const prompt = "prompt" in event ? event.prompt : undefined;
		if (isAutomatedPrompt(prompt)) return patch;
		const evalCtx = ctx as unknown as EvalCtx;
		const hasTurnRetro = config.retros.some(r => r.at === "turn");
		const hasTurnSuggestion = config.suggestions.some(s => s.at === "turn");
		if (!hasTurnRetro && !hasTurnSuggestion) return patch;

		const vars = collectVars(evalCtx, false);
		if (hasTurnRetro) {
			const retro = nudges.matchRetro(env, config.retros, "turn", vars, (name, error) =>
				log("retro-error", { name, error }),
			);
			if (retro) fireRetro(retro, evalCtx);
		}
		if (!hasTurnSuggestion) return patch;
		const suggestion = nudges.matchSuggestion(env, config.suggestions, "turn", vars, (name, error) =>
			log("suggestion-error", { name, error }),
		);
		if (!suggestion) return patch;
		const content = fireSuggestion(suggestion, evalCtx);
		return {
			...(patch ?? {}),
			message: { customType: "session-governor-suggestion", content, display: suggestion.display !== false },
		};
	});

	function compactionTarget(ctx: Pick<EvalCtx, "agent">): string | undefined {
		if (!config?.enabled || !config.afterCompaction) return undefined;
		return config.agents.includes(ctx.agent?.kind ?? "main") ? config.afterCompaction : undefined;
	}

	async function switchAfterCompaction(ctx: EvalCtx, entry: { id: string; method?: string }): Promise<boolean> {
		const selector = compactionTarget(ctx);
		if (!selector) return false;
		const details = { compactionId: entry.id, method: entry.method, selector };
		const warn = (reason: string) => {
			log("after-compaction-skipped", { ...details, reason });
			ctx.ui.notify(`[governor] After compaction: ${reason}`, "warning");
			return false;
		};
		const from = modelKey(ctx.models.current());
		const target = ctx.models.resolve(selector);
		if (!target) return warn(`No available model matches '${selector}'.`);
		if (from === modelKey(target)) return true;
		try {
			if (!(await pi.setModel(target))) return warn(`Could not select '${selector}'.`);
		} catch (err) {
			return warn(`Could not select '${selector}': ${err instanceof Error ? err.message : String(err)}`);
		}
		const to = modelKey(ctx.models.current() ?? target);
		state.lastProgrammatic = to;
		state.applied = undefined;
		record({ event: "after-compaction", ...details, from, to });
		ctx.ui.notify(`[governor] After compaction: ${from} → ${to}.`, "info");
		return true;
	}

	pi.on("session_compact", ({ compactionEntry }, ctx) => {
		nudges.mark("compaction", branchTurns(ctx.sessionManager?.getBranch?.() ?? []), Date.now());
		if (!compactionTarget(ctx)) return;
		const { id, method } = compactionEntry;
		if (compactionRunActive) {
			pendingCompaction = { id, method };
			return;
		}
		return serialize("session_compact", async () => {
			await switchAfterCompaction(ctx as never, { id, method });
		});
	});

	pi.on("turn_end", async (_e, ctx) => {
		lastCtx = ctx as never;
		await serialize("turn_end", async () => {
			const compacted = pendingCompaction;
			pendingCompaction = undefined;
			if (compacted && (await switchAfterCompaction(ctx as never, compacted))) compactionSwitchedMidRun = true;
			await evaluate(ctx as never, "turn_end", true);
		});
	});

	pi.on("agent_end", async (_e, ctx) => {
		runActive = false;
		nudges.quietToolCalls = 0;
		compactionRunActive = false;
		lastCtx = ctx as never;
		const compacted = pendingCompaction;
		pendingCompaction = undefined;
		await serialize("agent_end", async () => {
			const selected =
				(compacted ? await switchAfterCompaction(ctx as never, compacted) : false) || compactionSwitchedMidRun;
			compactionSwitchedMidRun = false;
			await evaluate(ctx as never, "agent_end", selected);
		});
	});

	pi.events.on(MARK_CHANNEL, data => {
		if (!isRecord(data) || typeof data.name !== "string" || !data.name.trim()) return;
		const turns = branchTurns(lastCtx?.sessionManager?.getBranch?.() ?? []);
		nudges.mark(data.name.trim(), turns, Date.now());
		log("mark", { name: data.name.trim(), turns, totalToolCalls: nudges.totalToolCalls });
	});

	pi.events.on(AFK_CHANNEL, data => {
		if (!isRecord(data) || typeof data.active !== "boolean") return;
		afk = data.active;
		log("afk", { active: afk });
		const ctx = lastCtx;
		if (ctx?.isIdle() && typeof data.waitUntil === "function") {
			const trigger = afk ? "afk-on" : "afk-off";
			data.waitUntil(serialize(trigger, () => evaluate(ctx, trigger)));
		}
	});

	async function evaluate(ctx: EvalCtx, trigger: string, pruneOnly = false): Promise<void> {
		if (!config?.enabled || rules.length === 0) return;
		if (!config.agents.includes(ctx.agent?.kind ?? "main")) return;

		const current = modelKey(ctx.model);
		if (!state.paused && state.lastProgrammatic && current !== state.lastProgrammatic) {
			state.paused = true;
			record({ event: "paused", expected: state.lastProgrammatic, current });
			ctx.ui.notify(
				`[governor] Manual model change to ${current} detected; model rules paused for this session (effort and prune rules stay active).`,
				"info",
			);
			return;
		}
		const effortNow = (): string => configuredEffort(ctx.sessionManager.getEntries()) ?? pi.getThinkingLevel();
		if (state.lastEffort && !state.effortPaused && effortNow() !== state.lastEffort) {
			state.effortPaused = true;
			record({ event: "effort-paused", expected: state.lastEffort, current: effortNow() });
			ctx.ui.notify(
				`[governor] Manual effort change to ${effortNow()} detected; effort-only rules paused for this session.`,
				"info",
			);
		}

		const vars = collectVars(ctx);
		const pool = pruneOnly ? rules.filter(isPruneOnly) : rules;
		const decision = decide(env, pool, vars, state);
		if (decision.kind === "none" || (pruneOnly && decision.kind === "revert")) return;
		const snapshot = {
			trigger,
			cost: Number(vars.cost.toFixed(4)),
			tokens: Number(vars.tokens),
			turns: Number(vars.turns),
			elapsed_min: Number(vars.elapsed_min.toFixed(2)),
			model: vars.model,
			afk: vars.afk,
		};
		const sessionBranch = ctx.sessionManager?.getBranch?.() ?? [];

		if (decision.kind === "revert") {
			const back = ctx.models.resolve(decision.to);
			const applied = state.applied;
			state.applied = undefined;
			if (!back || !(await pi.setModel(back))) {
				state.paused = true;
				record({ event: "paused", reason: "revert-failed", rule: decision.rule, target: decision.to, ...snapshot });
				ctx.ui.notify(`[governor] Could not restore ${decision.to}; automatic switching paused.`, "warning");
				return;
			}
			if (applied?.effort) {
				pi.setThinkingLevel(applied.effort as Parameters<typeof pi.setThinkingLevel>[0]);
				state.lastEffort = effortNow();
			}
			state.lastProgrammatic = modelKey(ctx.models.current() ?? back);
			record({ event: "reverted", rule: decision.rule, from: current, to: state.lastProgrammatic, effort: applied?.effort, ...snapshot });
			ctx.ui.notify(
				`[governor] Rule '${decision.rule}' no longer holds: ${current} → ${state.lastProgrammatic}. Next prompt uses it.`,
				"info",
			);
			return;
		}
		const { rule } = decision;

		if (decision.kind === "error") {
			state.fired.add(rule.name);
			record({ event: "skipped", rule: rule.name, reason: "eval-error", message: decision.message, ...snapshot });
			ctx.ui.notify(`[governor] Rule '${rule.name}' failed to evaluate (${decision.message}); rule disabled.`, "warning");
			return;
		}

		const skip = (reason: string, message: string) => {
			state.fired.add(rule.name);
			record({ event: "skipped", rule: rule.name, reason, target: rule.use, ...snapshot });
			ctx.ui.notify(`[governor] Rule '${rule.name}' matched but ${message}; rule disabled.`, "warning");
		};

		const latchCut = (): void => {
			const cutTs = userTimestamps(sessionBranch).filter(Number.isFinite).at(-1);
			if (cutTs === undefined || (state.cut && cutTs <= state.cut.cutTs)) {
				if (!rule.repeat) state.fired.add(rule.name);
				record({ event: "skipped", rule: rule.name, reason: "cut-not-advanced", ...snapshot });
				return;
			}
			state.cut = { rule: rule.name, cutTs };
			if (!rule.repeat) state.fired.add(rule.name);
			nudges.mark("prune", Number(vars.turns), Date.now());
			nudges.mark(rule.name, Number(vars.turns), Date.now());
			record({ event: "pruned", rule: rule.name, cutTs, repeat: rule.repeat, ...snapshot });
			ctx.ui.notify(
				`[governor] Rule '${rule.name}' (${rule.when}) matched at ${vars.tokens} tokens: tool results before this exchange are elided on the wire.`,
				"info",
			);
		};
		if (rule.use === undefined) {
			if (rule.effort && !state.effortPaused) {
				pi.setThinkingLevel(rule.effort as Parameters<typeof pi.setThinkingLevel>[0]);
				state.lastEffort = effortNow();
				if (!rule.prune) state.fired.add(rule.name);
				record({ event: "effort", rule: rule.name, effort: rule.effort, effortSet: state.lastEffort, ...snapshot });
				const clamped = state.lastEffort !== rule.effort ? ` (clamped to ${state.lastEffort})` : "";
				ctx.ui.notify(`[governor] Rule '${rule.name}' (${rule.when}): effort → ${rule.effort}${clamped}.`, "info");
			} else if (!rule.prune) state.fired.add(rule.name);
			if (rule.prune) latchCut();
			return;
		}

		const target = ctx.models.resolve(rule.use);
		if (!target) return skip("unresolved", `'${rule.use}' does not resolve to an available model`);
		const to = modelKey(target);
		if (to === current) {
			state.fired.add(rule.name);
			record({ event: "skipped", rule: rule.name, reason: "already-current", target: to, ...snapshot });
			return;
		}
		if (target.contextWindow > 0 && Number(vars.tokens) >= target.contextWindow) {
			return skip("context-too-small", `${to} window (${target.contextWindow}) is below current context (${vars.tokens})`);
		}

		const previousEffort = pi.getThinkingLevel();
		const ok = await pi.setModel(target);
		if (!ok) return skip("no-credentials", `no API key for ${to}`);
		if (rule.effort) {
			pi.setThinkingLevel(rule.effort as Parameters<typeof pi.setThinkingLevel>[0]);
			state.lastEffort = effortNow();
		}
		if (rule.revert) state.applied = { rule: rule.name, from: current, effort: rule.effort ? previousEffort : undefined };
		else state.fired.add(rule.name);
		state.lastProgrammatic = modelKey(ctx.models.current() ?? target);
		nudges.mark("model-switch", Number(vars.turns), Date.now());
		nudges.mark(rule.name, Number(vars.turns), Date.now());
		record({
			event: "switched",
			rule: rule.name,
			from: current,
			to: state.lastProgrammatic,
			effort: rule.effort,
			effortSet: rule.effort ? state.lastEffort : undefined,
			previousEffort: rule.revert ? previousEffort : undefined,
			revert: rule.revert,
			...snapshot,
		});
		ctx.ui.notify(
			`[governor] Rule '${rule.name}' (${rule.when}) matched at $${vars.cost.toFixed(2)}, ${vars.tokens} tokens: ${current} → ${state.lastProgrammatic}.`,
			"info",
		);
		if (rule.prune) latchCut();
	}

	pi.on("context", (event, ctx) => {
		lastWire = event.messages;
		const current = modelKey(ctx.model);
		if (
			current &&
			lastObservedModel &&
			current !== lastObservedModel &&
			config?.enabled &&
			config.pruneOnModelSwitch &&
			config.agents.includes(ctx.agent?.kind ?? "main")
		) {
			const branch = ctx.sessionManager.getBranch();
			const switchIndex = branch.findLastIndex(entry => entry.type === "model_change");
			const entry = branch[switchIndex];
			const confirmed =
				entry?.type === "model_change" &&
				entry.model === current &&
				entry.role !== "fallback" &&
				entry.role !== "prewalk" &&
				!entry.resolvedModelIsFallback;
			const cutTs = confirmed ? userTimestamps(branch.slice(0, switchIndex)).filter(Number.isFinite).at(-1) : undefined;
			if (cutTs !== undefined && (!state.cut || cutTs > state.cut.cutTs)) {
				const previous = lastObservedModel;
				state.cut = { rule: "model-switch", cutTs };
				nudges.mark("prune", branchTurns(branch), Date.now());
				nudges.mark("model-switch", branchTurns(branch), Date.now());
				record({ event: "pruned", rule: "model-switch", cutTs, repeat: true, from: previous, to: current });
				ctx.ui.notify(
					`[governor] Model switch ${previous} → ${current}: older tool results are elided on the wire.`,
					"info",
				);
			}
		}
		if (current) lastObservedModel = current;
		if (!state.cut || (config && !config.enabled)) return;
		const stats = emptyStats();
		const messages = pruneBeforeCut(event.messages, state.cut.cutTs, config?.epochShape, stats);
		if (messages === event.messages) return;
		lastPrune = { ...stats, model: modelKey(ctx.model) };
		const key = JSON.stringify(lastPrune);
		if (config?.debug && key !== lastPruneKey) log("context", lastPrune);
		lastPruneKey = key;
		return { messages };
	});

	pi.registerCommand("governor", {
		description: "Show governor rules, live variables, and pruning; `reset` re-arms all rules, `reload` re-reads config",
		handler: async (args, ctx) => {
			const sub = args.trim();
			if (sub === "reload") {
				reload();
				ctx.ui.notify(
					loadError
						? `[governor] Config rejected: ${loadError}`
						: `[governor] Reloaded ${rules.length} rule(s), ${config?.retros.length ?? 0} retro(s), ${config?.suggestions.length ?? 0} suggestion(s) from ${configPath}`,
					loadError ? "error" : "info",
				);
				return;
			}
			if (sub === "reset") {
				state = { fired: new Set(), paused: false, cut: state.cut, effortPaused: false };
				record({ event: "reset" });
				ctx.ui.notify("[governor] All rules re-armed; pause cleared (the epoch cut stays).", "info");
				return;
			}
			const vars = collectVars(ctx as never);
			const statusLabel = loadError
				? `DISABLED (${loadError})`
				: !config
					? `inert (no ${configPath})`
					: !config.enabled
						? "disabled in config"
						: state.paused
							? `armed; model rules paused (manual /model)${state.effortPaused ? ", effort rules paused (manual effort)" : ""}`
							: state.effortPaused
								? "armed; effort rules paused (manual effort)"
								: "armed";
			const evalExpr = (expr: string): string => {
				try {
					return String(env.evaluate(expr, vars as unknown as Record<string, unknown>));
				} catch (err) {
					return `error: ${err instanceof Error ? err.message.split("\n")[0] : err}`;
				}
			};
			const lines = [
				`governor: ${statusLabel}`,
				...(compactionTarget(ctx)
					? [`after compaction: ${compactionTarget(ctx)}${pendingCompaction ? " (pending until run end)" : ""}`]
					: []),
				`prune on model switch: ${config?.pruneOnModelSwitch ? "on" : "off"}`,
				`vars: cost=$${vars.cost.toFixed(4)} tokens=${vars.tokens}/${vars.context_window} (${vars.context_pct.toFixed(1)}%) turns=${vars.turns} elapsed_min=${vars.elapsed_min.toFixed(1)} model=${vars.model} agent=${vars.agent} turns_since_prune=${vars.turns_since_prune} prunable=${vars.prunable} blocked_streak=${vars.blocked_streak} attempts_on_goal=${vars.attempts_on_goal} quiet_tool_calls=${vars.quiet_tool_calls}`,
				...(pi.getAllTools().some(t => t.name === "progress")
					? []
					: [
							"WARNING: no `progress` tool (load agent-progress-tool-omp); blocked_streak/attempts_on_goal stay 0, stuck rules cannot fire",
						]),
				`prune: cut=${state.cut ? `${new Date(state.cut.cutTs).toISOString()} (rule ${state.cut.rule})` : "none"}`,
				lastPrune
					? `last pruned request (${lastPrune.model}): ${lastPrune.charsBefore - lastPrune.charsAfter} chars saved (~${Math.round((lastPrune.charsBefore - lastPrune.charsAfter) / 4)} tokens est.), epoch elided=${lastPrune.epochElided} (model-switch pruning: model-switch-prune-omp)`
					: "last pruned request: none this process",
				...rules.map(r => {
					const tag = state.applied?.rule === r.name ? "active" : state.fired.has(r.name) ? "fired" : "armed";
					const actions = [r.use, r.effort ? `effort=${r.effort}` : "", r.prune ? "prune" : ""].filter(Boolean).join("+");
					return `  [${tag}] ${r.name}: (${r.when}) → ${actions} [now=${evalExpr(r.when)}]`;
				}),
				...(config?.retros ?? []).map(r => `  [retro:${r.at}] ${r.name} → ${r.retro}: (${r.when}) [now=${evalExpr(r.when)}]`),
				...(config?.suggestions ?? []).map(s => {
					const src = s.items ? `pool(${s.items.length})` : "message";
					return `  [suggestion:${s.at}] ${s.name} (${src}): (${s.when}) [now=${evalExpr(s.when)}]`;
				}),
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
