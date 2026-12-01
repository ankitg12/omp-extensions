import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { Environment } from "@marcbachmann/cel-js";
import { EPOCH_SHAPE, type ElideShape } from "../model-switch-prune-omp/prune.ts";
import { isRecord } from "./guards.ts";

export const DEFAULT_CONFIG_PATH = join(homedir(), ".omp", "governor.yml");
export const DEFAULT_LOG_PATH = join(homedir(), ".omp", "logs", "governor.jsonl");

/** Preset for `prune.style: aggressive`: one-line marker, no head or tail. */
export const AGGRESSIVE_EPOCH_SHAPE: ElideShape = { minChars: 200, headChars: 0, tailChars: 0 };

export interface RuleConfig {
	name?: string;
	when: string;
	/** Model selector (`provider/id` or role) to switch to. Optional for effort-only or prune-only rules. */
	use?: string;
	/** Effort / thinking level to set when the rule fires (e.g. `low`, `medium`, `high`). Optional. */
	effort?: string;
	/** When true, switching back happens automatically once `when` turns false. */
	revert?: boolean;
	/** When true, elide prior-epoch tool outputs on the wire from the next turn onward. */
	prune?: boolean;
	/** Prune-only rules: re-fire whenever `when` is true again, advancing the cut. Ignored on model/effort rules. */
	repeat?: boolean;
	/** Optional alias for `effort` — accepted so configs can write either `effort` or `thinking`. */
	thinking?: string;
}

export interface SuggestionConfig {
	name: string;
	when: string;
	/** Fixed inline nudge text (mutually exclusive with `items` and `itemsFile`). */
	message?: string;
	/** Pool of prompts; one is picked randomly without repeating the previous pick (mutually exclusive with `message`). */
	items?: string[];
	/** Resolved path when `items` was loaded from `itemsFile` (JSON/YAML array or `{ items: [...] }`). */
	itemsFile?: string;
	/** Optional wrapper template; `{item}` is replaced with the rendered suggestion text. */
	wrapWith?: string;
	/** `tool` (default): `additionalContext` on `tool_result`; `turn`: injected at `before_agent_start`. */
	at?: "tool" | "turn";
	/** Show a visible notification on `tool` fires (default false), or show in transcript on `turn` fires (default true). */
	display?: boolean;
}

export interface RetroConfig {
	name: string;
	when: string;
	/** `agent-retro-omp` schedule name to emit on `retro:fire`; defaults to `name`. */
	retro: string;
	/** `tool` (default): evaluated on `tool_result`; `turn`: evaluated at `before_agent_start`. */
	at?: "tool" | "turn";
}

export interface ShiftConfig {
	enabled: boolean;
	/** Which agent kinds to govern (`main`, `subagent`, ...). Default `["main"]`. */
	agents: string[];
	/** JSONL event log path. */
	logPath: string;
	/** Emit verbose `context` prune logs. */
	debug: boolean;
	/** When true, fire `prune` automatically on any model change (rule or manual). Default false. */
	pruneOnModelSwitch: boolean;
	/** Elision thresholds for epoch pruning. `prune.style` chooses the preset; explicit numbers override it. */
	epochShape: ElideShape;
	/** Model selector or role to switch to right after compaction succeeds. Runs once per compaction. */
	afterCompaction?: string;
	/** Extra system-prompt instructions appended per active `provider/model`, read fresh from disk on every turn. */
	modelInstructions: Record<string, string>;
	/** Top-to-bottom priority list of inline/pool nudges evaluated on tool results or user turns. */
	suggestions: SuggestionConfig[];
	/** Top-to-bottom priority list of CEL-scheduled `agent-retro-omp` triggers. */
	retros: RetroConfig[];
	rules: RuleConfig[];
}

export interface CompiledRule {
	name: string;
	when: string;
	use?: string;
	effort?: string;
	revert: boolean;
	prune: boolean;
	repeat: boolean;
}

export const isEffortOnly = (r: { use?: string; effort?: string; thinking?: string }): boolean =>
	r.use === undefined && (r.effort ?? r.thinking) !== undefined;

export const isPruneOnly = (r: { use?: string; effort?: string; prune?: boolean }): boolean =>
	r.use === undefined && r.effort === undefined && r.prune === true;

const isNonEmptyText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "";

function parseAt(v: unknown, path: string, label: string): "tool" | "turn" | undefined {
	if (v === undefined) return undefined;
	if (v !== "tool" && v !== "turn") throw new Error(`${path}: ${label}: at must be 'tool' or 'turn'`);
	return v;
}

function resolveConfigPath(file: string, baseConfigPath: string): string {
	const expanded = file === "~" ? homedir() : file.startsWith("~/") ? join(homedir(), file.slice(2)) : file;
	return isAbsolute(expanded) ? expanded : resolve(dirname(baseConfigPath), expanded);
}

function loadItemsFile(filePath: string, configPath: string, name: string): string[] {
	if (!existsSync(filePath)) {
		throw new Error(`${configPath}: suggestion '${name}': itemsFile not found (${filePath})`);
	}
	const text = readFileSync(filePath, "utf8");
	const parsed: unknown = filePath.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
	const list = Array.isArray(parsed) ? parsed : isRecord(parsed) ? parsed.items : undefined;
	if (!Array.isArray(list) || list.length === 0 || list.some(x => !isNonEmptyText(x))) {
		throw new Error(`${configPath}: suggestion '${name}': itemsFile (${filePath}) must contain a non-empty 'items' list of strings`);
	}
	return list as string[];
}

function parseSuggestions(raw: unknown, path: string, seenNames: Set<string>): SuggestionConfig[] {
	if (raw !== undefined && !Array.isArray(raw)) throw new Error(`${path}: 'suggestions' must be a list`);
	const out: SuggestionConfig[] = [];
	for (const item of (raw ?? []) as unknown[]) {
		if (!isRecord(item) || !isNonEmptyText(item.name) || !isNonEmptyText(item.when)) {
			throw new Error(`${path}: each suggestion needs non-empty 'name' and 'when'`);
		}
		if (item.retro !== undefined) {
			throw new Error(`${path}: suggestion '${item.name}': retro schedules belong under top-level 'retros:'`);
		}
		const hasMessage = item.message !== undefined;
		const hasItems = item.items !== undefined;
		const hasItemsFile = item.itemsFile !== undefined;
		const sourceCount = Number(hasMessage) + Number(hasItems) + Number(hasItemsFile);
		if (sourceCount !== 1) {
			throw new Error(`${path}: suggestion '${item.name}': set exactly one of 'message', 'items', or 'itemsFile'`);
		}
		const entry: SuggestionConfig = { name: item.name, when: item.when };
		if (hasMessage) {
			if (!isNonEmptyText(item.message)) {
				throw new Error(`${path}: suggestion '${item.name}': 'message' must be a non-empty string`);
			}
			entry.message = item.message;
		} else if (hasItems) {
			if (!Array.isArray(item.items) || item.items.length === 0 || item.items.some(x => !isNonEmptyText(x))) {
				throw new Error(`${path}: suggestion '${item.name}': 'items' must be a non-empty list of strings`);
			}
			entry.items = item.items as string[];
		} else {
			if (!isNonEmptyText(item.itemsFile)) {
				throw new Error(`${path}: suggestion '${item.name}': 'itemsFile' must be a non-empty file path`);
			}
			const resolved = resolveConfigPath(item.itemsFile, path);
			entry.itemsFile = resolved;
			entry.items = loadItemsFile(resolved, path, item.name);
		}
		if (item.wrapWith !== undefined) {
			if (!isNonEmptyText(item.wrapWith)) {
				throw new Error(`${path}: suggestion '${item.name}': 'wrapWith' must be a non-empty string`);
			}
			entry.wrapWith = item.wrapWith;
		}
		const at = parseAt(item.at, path, `suggestion '${item.name}'`);
		if (at !== undefined) entry.at = at;
		if (item.display !== undefined) {
			if (typeof item.display !== "boolean") {
				throw new Error(`${path}: suggestion '${item.name}': 'display' must be a boolean`);
			}
			entry.display = item.display;
		}
		if (seenNames.has(item.name)) throw new Error(`${path}: duplicate nudge name '${item.name}'`);
		seenNames.add(item.name);
		out.push(entry);
	}
	return out;
}

function parseRetros(raw: unknown, path: string, seenNames: Set<string>): RetroConfig[] {
	if (raw !== undefined && !Array.isArray(raw)) throw new Error(`${path}: 'retros' must be a list`);
	const out: RetroConfig[] = [];
	for (const item of (raw ?? []) as unknown[]) {
		if (!isRecord(item) || !isNonEmptyText(item.name) || !isNonEmptyText(item.when)) {
			throw new Error(`${path}: each retro needs non-empty 'name' and 'when'`);
		}
		if (item.message !== undefined || item.items !== undefined) {
			throw new Error(`${path}: retro '${item.name}': inline messages/items belong under top-level 'suggestions:'`);
		}
		const retro = item.retro === undefined ? item.name : item.retro;
		if (!isNonEmptyText(retro)) {
			throw new Error(`${path}: retro '${item.name}': 'retro' must be a non-empty string`);
		}
		const at = parseAt(item.at, path, `retro '${item.name}'`);
		if (seenNames.has(item.name)) throw new Error(`${path}: duplicate nudge name '${item.name}'`);
		seenNames.add(item.name);
		out.push({ name: item.name, when: item.when, retro, ...(at !== undefined ? { at } : {}) });
	}
	return out;
}

/** Load config. Returns `undefined` when the file does not exist (engine inert). Throws on malformed content. */
export function loadConfig(path: string): ShiftConfig | undefined {
	if (!existsSync(path)) return undefined;
	const text = readFileSync(path, "utf8");
	const raw: unknown = path.endsWith(".json") ? JSON.parse(text) : Bun.YAML.parse(text);
	if (!isRecord(raw) || Array.isArray(raw)) throw new Error(`${path}: expected a mapping at top level`);
	const obj = raw;
	if (obj.rules !== undefined && !Array.isArray(obj.rules)) throw new Error(`${path}: 'rules' must be a list`);
	if (obj.pruneOnModelSwitch !== undefined && typeof obj.pruneOnModelSwitch !== "boolean") {
		throw new Error(`${path}: 'pruneOnModelSwitch' must be a boolean`);
	}
	if (obj.afterCompaction !== undefined && !isNonEmptyText(obj.afterCompaction)) {
		throw new Error(`${path}: 'afterCompaction' must be a non-empty model selector or role`);
	}
	if (
		obj.modelInstructions !== undefined &&
		(!isRecord(obj.modelInstructions) || Object.values(obj.modelInstructions).some(v => !isNonEmptyText(v)))
	) {
		throw new Error(`${path}: 'modelInstructions' must map provider/model selectors to non-empty file paths`);
	}
	const modelInstructions: Record<string, string> = {};
	for (const [model, file] of Object.entries((obj.modelInstructions ?? {}) as Record<string, string>)) {
		if (!model.includes("/") || model.startsWith("/") || model.endsWith("/")) {
			throw new Error(`${path}: invalid modelInstructions selector '${model}'`);
		}
		const expanded = file === "~" ? homedir() : file.startsWith("~/") ? join(homedir(), file.slice(2)) : file;
		modelInstructions[model] = isAbsolute(expanded) ? expanded : resolve(dirname(path), expanded);
	}

	const nudgeNames = new Set<string>();
	const suggestions = parseSuggestions(obj.suggestions, path, nudgeNames);
	const retros = parseRetros(obj.retros, path, nudgeNames);

	const prune = isRecord(obj.prune) ? obj.prune : {};
	if (prune.foreign !== undefined) {
		throw new Error(
			`${path}: prune.foreign moved to model-switch-prune-omp (~/.omp/agent/model-switch-prune.json "mode"); remove it here`,
		);
	}
	const style = prune.style ?? "soft";
	if (style !== "soft" && style !== "aggressive") {
		throw new Error(`${path}: prune.style must be 'soft' or 'aggressive'`);
	}
	const epochShape = { ...(style === "aggressive" ? AGGRESSIVE_EPOCH_SHAPE : EPOCH_SHAPE) };
	for (const key of ["minChars", "headChars", "tailChars"] as const) {
		const v = prune[key];
		if (v === undefined) continue;
		if (typeof v !== "number" || !Number.isInteger(v) || v < 0) {
			throw new Error(`${path}: prune.${key} must be a non-negative integer`);
		}
		epochShape[key] = v;
	}
	if (epochShape.headChars + epochShape.tailChars >= epochShape.minChars) {
		throw new Error(`${path}: prune.headChars + prune.tailChars must be below prune.minChars, or nothing is saved`);
	}

	return {
		enabled: obj.enabled !== false,
		agents: Array.isArray(obj.agents) ? obj.agents.map(String) : ["main"],
		rules: (obj.rules ?? []) as RuleConfig[],
		afterCompaction: typeof obj.afterCompaction === "string" ? obj.afterCompaction.trim() : undefined,
		pruneOnModelSwitch: obj.pruneOnModelSwitch === true,
		logPath: typeof obj.logPath === "string" ? obj.logPath : DEFAULT_LOG_PATH,
		epochShape,
		debug: obj.debug === true || prune.debug === true,
		modelInstructions,
		suggestions,
		retros,
	};
}

/** Type-check every rule up front. Any invalid rule rejects the whole set: dropping one would silently change first-match order. */
export function compileRules(env: Environment, rules: RuleConfig[]): CompiledRule[] {
	const names = new Set<string>();
	return rules.map((rule, i) => {
		const label = rule?.name ?? `rule[${i}]`;
		if (!rule || typeof rule.when !== "string") throw new Error(`${label}: 'when' must be a string`);
		if (rule.use !== undefined && typeof rule.use !== "string") throw new Error(`${label}: 'use' must be a string`);
		const prune = rule.prune === true;
		const effort = rule.effort ?? rule.thinking;
		if (effort !== undefined && typeof effort !== "string") throw new Error(`${label}: 'effort' must be a string`);
		if (rule.use === undefined && !prune && effort === undefined) {
			throw new Error(`${label}: needs 'use', 'effort', or 'prune: true'`);
		}
		if (rule.use === undefined && rule.revert) throw new Error(`${label}: 'revert' needs 'use'`);
		if (rule.repeat && (rule.use !== undefined || effort !== undefined)) {
			throw new Error(`${label}: 'repeat' applies only to prune-only rules`);
		}
		if (rule.revert && prune) throw new Error(`${label}: 'revert' and 'prune' cannot be combined`);
		if (names.has(label)) throw new Error(`${label}: duplicate rule name`);
		names.add(label);
		const checked = env.check(rule.when) as { valid: boolean; type?: string; error?: Error };
		if (!checked.valid) throw new Error(`${label}: ${checked.error?.message.split("\n")[0] ?? "invalid expression"}`);
		if (checked.type !== "bool") throw new Error(`${label}: 'when' must be bool, got ${checked.type}`);
		return { name: label, when: rule.when, use: rule.use, effort, revert: rule.revert === true, prune, repeat: rule.repeat === true };
	});
}

/** Type-check every `when` expression in `suggestions` and `retros`. Returns human-readable error strings. */
export function compileNudges(
	env: Environment,
	config: Pick<ShiftConfig, "suggestions" | "retros">,
): string[] {
	const errors: string[] = [];
	const checkList = (kind: "suggestion" | "retro", list: ReadonlyArray<{ name: string; when: string }>) => {
		for (const item of list) {
			const check = env.check(item.when) as { valid: boolean; type?: string; error?: Error };
			if (!check.valid) errors.push(`${kind} '${item.name}': ${check.error?.message.split("\n")[0] ?? "invalid expression"}`);
			else if (check.type !== "bool") errors.push(`${kind} '${item.name}': 'when' must be bool, got ${check.type}`);
		}
	};
	checkList("suggestion", config.suggestions);
	checkList("retro", config.retros);
	return errors;
}
