import { createHash } from "node:crypto";
import type { AdmissionRule, ExtensionContext, ToolCallDecision, ToolCallEvent } from "../types";

export const CLASSIFICATION =
  "Use `learn` for facts, conventions, and corrections. Reserve a skill for a repeatable multi-step procedure with a plausible trigger.";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function fingerprint(input: Record<string, unknown>): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex").slice(0, 12);
}

export const manageSkillRule: AdmissionRule = {
  toolName: "manage_skill",
  async handle(event: ToolCallEvent, context: ExtensionContext): Promise<ToolCallDecision | undefined> {
    const input = event.input ?? {};
    if (input.action !== "create") return undefined;

    const currentFingerprint = fingerprint(input);
    const name = typeof input.name === "string" ? input.name : "(unnamed)";

    if (!context.hasUI) {
      return {
        block: true,
        reason: `Managed-skill creation for '${name}' requires explicit user approval in an interactive OMP session.`,
      };
    }

    const approved = await context.ui.confirm(
      "Approve managed skill creation?",
      [`Create '${name}' (${currentFingerprint})?`, CLASSIFICATION].join("\n\n"),
    );
    if (!approved) {
      return {
        block: true,
        reason: `User did not approve managed-skill creation for '${name}'. Use \`learn\` instead when the content is a fact, convention, or correction.`,
      };
    }

    return undefined;
  },
};
