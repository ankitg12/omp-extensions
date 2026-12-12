import { AdmissionDispatcher, defaultLogPath, fileLogger } from "./core";
import { learnRule } from "./rules/learn";
import { manageSkillRule } from "./rules/manage-skill";
import { createReuseFreezeRule, ReuseFreezeState } from "./rules/reuse-freeze";
import { createStrictRule, StrictState } from "./rules/strict";
import { subagentRule } from "./rules/subagent";
import type { ExtensionApi, ExtensionContext } from "./types";

export * from "./core";
export * from "./rules/learn";
export * from "./rules/manage-skill";
export * from "./rules/reuse-freeze";
export * from "./rules/subagent";
export * from "./rules/strict";
export * from "./types";

export function createToolAdmissionDispatcher(
  strict: StrictState = StrictState.fromEnv(),
  reuseFreeze: ReuseFreezeState = new ReuseFreezeState(),
): AdmissionDispatcher {
  const dispatcher = new AdmissionDispatcher();
  dispatcher.setGate(createReuseFreezeRule(reuseFreeze), "reuse-freeze");
  dispatcher.addGate(createStrictRule(strict), "strict");
  dispatcher.register(manageSkillRule);
  dispatcher.register(subagentRule);
  dispatcher.register(learnRule);
  return dispatcher;
}

export default function toolAdmission(pi: ExtensionApi): void {
  const strict = StrictState.load();
  const reuseFreeze = new ReuseFreezeState();
  const dispatcher = createToolAdmissionDispatcher(strict, reuseFreeze);
  const log = fileLogger(defaultLogPath());
  dispatcher.log = log;
  log(`load cwd=${process.cwd()} ${strict.status()}`);
  reuseFreeze.attach(pi);
  dispatcher.attach(pi);
  const update = (args: string, ctx: ExtensionContext) => {
    const status = strict.command(args);
    log(`strict ${args} -> ${status}`);
    ctx.ui.setStatus?.("strict", strict.enabled ? "SUPERVISE" : undefined);
    ctx.ui.notify?.(status, "info");
  };
  pi.registerCommand?.("strict", {
    description: "Supervise tool calls: on|off|toggle|status|allow <tools>|deny <tools>",
    handler: (args, ctx) => update(args ?? "", ctx),
  });
  pi.registerShortcut?.("ctrl+alt+s", {
    description: "Toggle tool-call supervision",
    handler: (ctx) => update("toggle", ctx),
  });
}
