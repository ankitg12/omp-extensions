// Config loading for agent-afk.
//
// Config: ~/.omp/agent/agent-afk.yml (see agent-afk.schema.json for options).

import { readFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";

export interface AfkConfig {
	debounceMs: number;
	checkIntervalMs: number;
	debug: boolean;
	agents: string[];
}

const DEFAULT_CONFIG: AfkConfig = {
	debounceMs: 120_000,
	checkIntervalMs: 15_000,
	debug: false,
	agents: ["main"],
};

export function loadConfig(): AfkConfig {
	const path = join(homedir(), ".omp", "agent", "agent-afk.yml");
	let raw: unknown;
	try {
		raw = Bun.YAML.parse(readFileSync(path, "utf-8"));
	} catch (error) {
		throw new Error(`agent-afk: failed to load ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`agent-afk: ${path} must contain a YAML mapping`);
	}
	const config = raw as Record<string, unknown>;
	for (const key of Object.keys(config)) {
		if (!Object.hasOwn(DEFAULT_CONFIG, key)) throw new Error(`agent-afk: unknown config property '${key}'`);
	}
	for (const key of ["debounceMs", "checkIntervalMs"] as const) {
		const value = config[key];
		if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value <= 0)) {
			throw new Error(`agent-afk: '${key}' must be a positive number`);
		}
	}
	if (config.debug !== undefined && typeof config.debug !== "boolean") {
		throw new Error("agent-afk: 'debug' must be a boolean");
	}
	if (config.agents !== undefined && (!Array.isArray(config.agents) || config.agents.some((agent: unknown) => typeof agent !== "string"))) {
		throw new Error("agent-afk: 'agents' must be an array of strings");
	}
	return { ...DEFAULT_CONFIG, ...config } as AfkConfig;
}
