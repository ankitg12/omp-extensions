import { withFormMarker } from "./form-marker";
import type {
  AdmissionRule,
  ExtensionApi,
  ExtensionContext,
  ToolCallDecision,
  ToolCallEvent,
} from "./types";

export type AdmissionLog = (msg: string) => void;

export function fileLogger(path: string): AdmissionLog {
  return (msg) => {
    try {
      require("node:fs").appendFileSync(path, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      // Logging must never break a tool call.
    }
  };
}

export function defaultLogPath(env: Record<string, string | undefined> = process.env): string {
  return (
    env.OMP_TOOL_ADMISSION_LOG ??
    require("node:path").join(require("node:os").homedir(), ".omp", "agent", "tool-admission.log")
  );
}

export class AdmissionDispatcher {
  private rules: Map<string, AdmissionRule> = new Map();
  log: AdmissionLog = () => { };
  // Runs before per-tool rules for every call (e.g. reuse-freeze, strict mode).
  private gates: Array<{ rule: AdmissionRule; stage: string }> = [];

  setGate(rule: AdmissionRule, stage = "strict"): this {
    this.gates = [{ rule, stage }];
    return this;
  }

  addGate(rule: AdmissionRule, stage = "strict"): this {
    this.gates.push({ rule, stage });
    return this;
  }

  register(rule: AdmissionRule): this {
    this.rules.set(rule.toolName, rule);
    return this;
  }

  getRule(toolName: string): AdmissionRule | undefined {
    return this.rules.get(toolName);
  }

  async handle(
    event: ToolCallEvent,
    context: ExtensionContext,
  ): Promise<ToolCallDecision | undefined> {
    const toolName = event.toolName;
    if (!toolName) return undefined;

    const id = event.toolCallId ?? "-";
    for (const { rule, stage } of this.gates) {
      const gated = await rule.handle(event, context);
      if (gated?.block) {
        this.log(`tool=${toolName} id=${id} stage=${stage} decision=block reason=${JSON.stringify(gated.reason ?? "")}`);
        return gated;
      }
    }

    const rule = this.rules.get(toolName);
    if (!rule) {
      this.log(`tool=${toolName} id=${id} decision=allow`);
      return undefined;
    }

    const result = await rule.handle(event, context);
    const decision = result?.block ? "block" : result?.input ? "modify" : "allow";
    this.log(
      `tool=${toolName} id=${id} stage=rule decision=${decision}` +
      (result?.reason ? ` reason=${JSON.stringify(result.reason)}` : ""),
    );
    return result;
  }

  attach(pi: ExtensionApi): void {
    pi.on("tool_call", (event, context) => this.handle(event, withFormMarker(context)));
  }
}
