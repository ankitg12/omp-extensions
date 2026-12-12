import type { AdmissionRule, ExtensionContext, ToolCallDecision, ToolCallEvent } from "../types";

export interface SpawnSummary {
  name: string;
  agent: string;
  task: string;
}

function shortTask(value: unknown): string {
  if (typeof value !== "string") return "(task not provided)";
  const compact = value.replace(/\s+/g, " ").trim();
  if (!compact) return "(task not provided)";
  return compact.length > 240 ? `${compact.slice(0, 237)}...` : compact;
}

export function summarizeSpawns(input: Record<string, unknown>): SpawnSummary[] {
  if (Array.isArray(input.tasks)) {
    return input.tasks.map((value, index) => {
      const task = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
      return {
        name: typeof task.name === "string" && task.name ? task.name : `spawn ${index + 1}`,
        agent: typeof task.agent === "string" && task.agent ? task.agent : "default",
        task: shortTask(task.task),
      };
    });
  }

  return [
    {
      name: typeof input.name === "string" && input.name ? input.name : "spawn 1",
      agent: typeof input.agent === "string" && input.agent ? input.agent : "default",
      task: shortTask(input.task),
    },
  ];
}

function approvalMessage(spawns: SpawnSummary[]): string {
  const noun = spawns.length === 1 ? "subagent" : "subagents";
  const lines = spawns.map(({ name, agent, task }) => `- ${name} [${agent}]: ${task}`);
  return [
    `Spawn ${spawns.length} ${noun}?`,
    ...lines,
    "Subagents add latency and cost. Approve only when delegation materially helps.",
  ].join("\n\n");
}

export const subagentRule: AdmissionRule = {
  toolName: "task",
  async handle(event: ToolCallEvent, context: ExtensionContext): Promise<ToolCallDecision | undefined> {
    const spawns = summarizeSpawns(event.input ?? {});
    if (!context.hasUI) {
      return {
        block: true,
        reason: `Spawning ${spawns.length} subagent${spawns.length === 1 ? "" : "s"} requires explicit user approval in an interactive OMP session.`,
      };
    }

    const approved = await context.ui.confirm("Approve subagent spawn?", approvalMessage(spawns));
    if (!approved) {
      return {
        block: true,
        reason:
          "User did not approve the subagent spawn. Continue in the current agent or ask again only if delegation is necessary.",
      };
    }

    return undefined;
  },
};
