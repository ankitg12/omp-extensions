import { appendFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import type { Model } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

const PLANNER_ROLE = "@slow";
const TARGET_ROLE = "@smol";
const DEMOTION_TOOLS: Record<string, true> = { edit: true, write: true };
const STATUS_KEY = "handoff-prewalk";

interface ArmedHandoff {
 target: Model;
 generation: number;
}
function modelName(model: Model): string {
 return `${model.provider}/${model.id}`;
}

function log(event: string, fields: Record<string, unknown> = {}): void {
 try {
  const path = process.env.OMP_HANDOFF_PREWALK_LOG ?? join(homedir(), ".omp", "agent", "handoff-prewalk.log");
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify({ timestamp: new Date().toISOString(), event, ...fields })}\n`, "utf8");
 } catch {
  // Diagnostics must never break model switching.
 }
}


export default function handoffPrewalk(pi: ExtensionAPI): void {
 pi.setLabel("handoff-prewalk");
 log("loaded", { plannerRole: PLANNER_ROLE, targetRole: TARGET_ROLE });


 let generation = 0;
 let armed: ArmedHandoff | undefined;

 function disarm(): void {
  generation += 1;
  armed = undefined;
 }

 function resolveRoles(ctx: ExtensionContext): { planner: Model; target: Model } | undefined {
  const planner = ctx.models.resolve(PLANNER_ROLE);
  const target = ctx.models.resolve(TARGET_ROLE);
  if (!planner || !target) {
   const missing = [!planner && PLANNER_ROLE, !target && TARGET_ROLE].filter(Boolean).join(" and ");
   ctx.ui.notify(`Handoff prewalk disabled: could not resolve ${missing}.`, "warning");
   log("role_resolution_failed", { missing });
   return undefined;
  }
  if (planner.provider === target.provider && planner.id === target.id) {
   log("same_model_roles", { model: modelName(planner) });
   ctx.ui.notify(`Handoff prewalk disabled: ${PLANNER_ROLE} and ${TARGET_ROLE} resolve to the same model.`, "warning");
   return undefined;
  }
  return { planner, target };
 }

 pi.on("session_switch", async (event, ctx) => {
  disarm();
  ctx.ui.setStatus(STATUS_KEY, undefined);
  log("session_switch", { reason: event.reason, generation });
  if (event.reason !== "handoff") return;

  const roles = resolveRoles(ctx);
  if (!roles) return;

  const myGeneration = generation;
  log("planner_switch_started", { generation: myGeneration, model: modelName(roles.planner) });
  const switched = await pi.setModel(roles.planner);
  if (generation !== myGeneration) return;
  log("planner_switch_finished", { generation: myGeneration, switched });
  if (!switched) {
   ctx.ui.notify(`Handoff prewalk disabled: could not switch to ${PLANNER_ROLE}.`, "warning");
   return;
  }

  armed = { target: roles.target, generation: myGeneration };
  log("armed", { generation: myGeneration, target: modelName(roles.target) });
  ctx.ui.setStatus(STATUS_KEY, `Pre-walk → ${TARGET_ROLE}`);
  ctx.ui.notify(`Handoff prewalk armed: ${PLANNER_ROLE} now, ${TARGET_ROLE} after the first successful edit/write.`);
 });

 pi.on("tool_execution_end", async (event, ctx) => {
  const pending = armed;
  if (!pending || pending.generation !== generation || event.isError || !DEMOTION_TOOLS[event.toolName]) return;
  log("demotion_triggered", { generation: pending.generation, toolName: event.toolName });

  // Claim the one-shot before awaiting so parallel tool completions cannot demote twice.
  armed = undefined;
  const switched = await pi.setModel(pending.target);
  if (pending.generation !== generation) return;
  log("demotion_finished", { generation: pending.generation, switched, target: modelName(pending.target) });
  if (!switched) {
   ctx.ui.notify(`Handoff prewalk could not switch to ${TARGET_ROLE}; it will retry after the next successful edit/write.`, "warning");
   armed = pending;
   return;
  }
  ctx.ui.setStatus(STATUS_KEY, undefined);
  ctx.ui.notify(`Handoff prewalk complete: switched to ${TARGET_ROLE}.`);
 });

 pi.on("session_shutdown", (_event, ctx) => {
  disarm();
  ctx.ui.setStatus(STATUS_KEY, undefined);
  log("shutdown", { generation });
 });
}
