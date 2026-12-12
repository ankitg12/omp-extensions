import type {
  AdmissionRule,
  ExtensionContext,
  ToolCallDecision,
  ToolCallEvent,
} from "../types";

// Strict mode: when enabled, every tool call not on the whitelist needs user
// approval. Call level only: the whitelist matches tool names.
// Startup defaults: OMP_STRICT=1|true|on, OMP_STRICT_ALLOW="read,grep".
// Runtime control: /strict on|off|toggle|status|allow <t,..>|deny <t,..>.

export class StrictState {
  enabled: boolean;
  allow: Set<string>;

  constructor(enabled = false, allow: Iterable<string> = []) {
    this.enabled = enabled;
    this.allow = new Set(allow);
  }

  static fromEnv(env: Record<string, string | undefined> = process.env): StrictState {
    const v = (env.OMP_STRICT ?? "").toLowerCase();
    return new StrictState(
      v === "1" || v === "true" || v === "on",
      splitList(env.OMP_STRICT_ALLOW ?? ""),
    );
  }

  // Config: ~/.omp/agent/tool-admission.yml (override path: OMP_TOOL_ADMISSION_CONFIG)
  // See tool-admission.schema.json for the supported options.
  // Strict is on when enabled=true AND (projects is empty OR cwd is inside one).
  // enabled=false turns it off everywhere.
  // Env OMP_STRICT, when set, overrides both; allow lists merge.
  static load(
    cwd: string = process.cwd(),
    env: Record<string, string | undefined> = process.env,
    configPath: string = defaultConfigPath(env),
  ): StrictState {
    const state = StrictState.fromEnv(env);
    const cfg = readStrictConfig(configPath);
    if (env.OMP_STRICT === undefined) {
      state.enabled =
        cfg.enabled &&
        (cfg.projects.length === 0 || cfg.projects.some((p) => isInside(cwd, p)));
    }
    for (const t of cfg.allow) state.allow.add(t);
    return state;
  }

  status(): string {
    const list = [...this.allow].sort().join(", ") || "(none)";
    return `strict: ${this.enabled ? "ON" : "OFF"}; whitelist: ${list}`;
  }

  // Returns a status line for the user.
  command(args: string): string {
    const [verb = "status", ...rest] = args.trim().split(/\s+/);
    const tools = splitList(rest.join(","));
    switch (verb) {
      case "on":
        if (!this.enabled) this.allow.clear();
        this.enabled = true;
        break;
      case "off":
        this.enabled = false;
        break;
      case "toggle":
        this.enabled = !this.enabled;
        if (this.enabled) this.allow.clear();
        break;
      case "allow":
        for (const t of tools) this.allow.add(t);
        break;
      case "deny":
        for (const t of tools) this.allow.delete(t);
        break;
      case "status":
      case "":
        break;
      default:
        return `unknown: '${verb}'. Use on|off|toggle|status|allow <tools>|deny <tools>`;
    }
    return this.status();
  }
}

export interface StrictConfig {
  enabled: boolean;
  projects: string[];
  allow: string[];
}

const home = () => require("node:os").homedir() as string;

export function defaultConfigPath(env: Record<string, string | undefined> = process.env): string {
  return (
    env.OMP_TOOL_ADMISSION_CONFIG ??
    require("node:path").join(home(), ".omp", "agent", "tool-admission.yml")
  );
}

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? home() + p.slice(1) : p;
}

export function isInside(cwd: string, project: string): boolean {
  const path = require("node:path");
  const root = path.resolve(expandHome(project));
  const rel = path.relative(root, path.resolve(cwd));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function readStrictConfig(configPath: string): StrictConfig {
  let raw: unknown;
  try {
    raw = Bun.YAML.parse(require("node:fs").readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(`tool-admission: failed to load ${configPath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`tool-admission: ${configPath} must contain a YAML mapping`);
  }
  const config = raw as Record<string, unknown>;
  for (const key of Object.keys(config)) {
    if (key !== "strict") throw new Error(`tool-admission: unknown config property '${key}'`);
  }
  if (config.strict === undefined) return { enabled: false, projects: [], allow: [] };
  if (!config.strict || typeof config.strict !== "object" || Array.isArray(config.strict)) {
    throw new Error("tool-admission: 'strict' must be a mapping");
  }
  const strict = config.strict as Record<string, unknown>;
  for (const key of Object.keys(strict)) {
    if (!["enabled", "projects", "allow"].includes(key)) {
      throw new Error(`tool-admission: unknown config property 'strict.${key}'`);
    }
  }
  if (strict.enabled !== undefined && typeof strict.enabled !== "boolean") {
    throw new Error("tool-admission: 'strict.enabled' must be a boolean");
  }
  for (const key of ["projects", "allow"] as const) {
    const value = strict[key];
    if (value !== undefined && (!Array.isArray(value) || value.some((item: unknown) => typeof item !== "string"))) {
      throw new Error(`tool-admission: 'strict.${key}' must be an array of strings`);
    }
  }
  return {
    enabled: (strict.enabled as boolean | undefined) ?? false,
    projects: (strict.projects as string[] | undefined) ?? [],
    allow: (strict.allow as string[] | undefined) ?? [],
  };
}

export function splitList(s: string): string[] {
  return s
    .split(/[,\s]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

// Absolute forms of path-like inputs, so WezTerm hyperlink rules make them
// clickable (its rules match only /abs or ~/ paths). ';' separates paths;
// a trailing :selector (e.g. :50-100) is dropped. URLs are skipped.
export function absolutePaths(
  input: Record<string, unknown> | undefined,
  cwd: string = process.cwd(),
): string[] {
  if (!input) return [];
  const path = require("node:path");
  const out: string[] = [];
  for (const key of ["path", "file", "file_path", "cwd"]) {
    const v = input[key];
    if (typeof v !== "string") continue;
    for (const part of v.split(";")) {
      const p = part.trim().replace(/:[0-9+\-,]*$|:raw$/, "");
      if (!p || /^[a-z]+:\/\//i.test(p)) continue;
      out.push(path.resolve(cwd, expandHome(p)));
    }
  }
  return out;
}

export function summarizeInput(
  input: Record<string, unknown> | undefined,
  cwd: string = process.cwd(),
): string {
  if (!input) return "(no input)";
  let text = JSON.stringify(input, null, 2);
  if (text.length > 600) text = `${text.slice(0, 597)}...`;
  const files = absolutePaths(input, cwd);
  return files.length ? `${text}\n\n${files.map((f) => `→ ${f}`).join("\n")}` : text;
}

// Whitelist changes only by config or /strict allow — never from the prompt.
export const ALLOW = "Allow";
export const DENY = "Deny with reason";

export function createStrictRule(state: StrictState): AdmissionRule {
  return {
    toolName: "*",
    async handle(
      event: ToolCallEvent,
      context: ExtensionContext,
    ): Promise<ToolCallDecision | undefined> {
      if (!state.enabled) return undefined;
      const tool = event.toolName ?? "(unknown)";
      if (state.allow.has(tool)) return undefined;

      if (!context.hasUI) {
        return {
          block: true,
          reason: `Strict mode: '${tool}' blocked (no UI to ask for approval).`,
        };
      }

      const body = summarizeInput(event.input);

      if (typeof context.ui.approve === "function") {
        const title = `Supervise: ${tool}`;
        const compactInput = JSON.stringify(event.input ?? {});
        const fullInput = JSON.stringify(event.input ?? {}, null, 2);
        const answer = await context.ui.approve({
          compact: `${title}\n${compactInput}`,
          full: `${title}\n${fullInput}`,
        });
        return answer === "once"
          ? undefined
          : { block: true, reason: `User denied '${tool}' in strict mode.` };
      }

      if (typeof context.ui.select === "function") {
        const choice = await context.ui.select(`Strict mode: ${tool}\n${body}`, [
          ALLOW,
          DENY,
        ]);
        if (choice === ALLOW) return undefined;
        // Deny, or dialog dismissed: fail closed and ask why.
        const why =
          choice === DENY && typeof context.ui.input === "function"
            ? await context.ui.input("Reason for denial")
            : undefined;
        return {
          block: true,
          reason: `User denied '${tool}' in strict mode: ${why || "no reason given"}`,
        };
      }

      const ok = await context.ui.confirm(`Strict mode: allow ${tool}?`, body);
      return ok
        ? undefined
        : { block: true, reason: `User denied '${tool}' in strict mode.` };
    },
  };
}
