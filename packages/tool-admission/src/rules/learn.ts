import type {
  AdmissionRule,
  ExtensionContext,
  ExtensionUISelectItem,
  ToolCallDecision,
  ToolCallEvent,
} from "../types";

export interface LearnInput {
  memory?: unknown;
  context?: unknown;
  skill?: unknown;
}

export const learnRule: AdmissionRule = {
  toolName: "learn",
  async handle(
    event: ToolCallEvent,
    context: ExtensionContext,
  ): Promise<ToolCallDecision | undefined> {
    const input = (event.input ?? {}) as LearnInput;
    const memoryText = typeof input.memory === "string" ? input.memory : "";

    if (!context.hasUI) {
      return {
        block: true,
        reason:
          "Calling `learn` requires explicit user confirmation in an interactive session.",
      };
    }

    const preview =
      memoryText.length > 300 ? `${memoryText.slice(0, 297)}...` : memoryText;

    // Check if rich select dialog is available on context.ui
    if (typeof context.ui.select === "function") {
      const options: ExtensionUISelectItem[] = [
        {
          label: "Approve",
          description:
            "Save to long-term memory (~/.omp/agent/memories/.../learned.md)",
        },
        {
          label: "Revise text",
          description: "Edit the memory text before saving",
        },
        {
          label: "Suggest a change",
          description: "Tell the agent what to fix; it rewrites the memory",
        },
        {
          label: "Save as Note instead",
          description: "Redirect to ~/Notes/ instead of long-term memory",
        },
        {
          label: "Deny",
          description: "Do not save or record this memory",
        },
      ];

      // Lines after the first are rendered as dialog detail (subtitle) by
      // omp's HookSelector in both the classic TUI and Tern native surfaces.
      const contextText =
        typeof input.context === "string" && input.context.trim()
          ? `\n\nContext: ${input.context.trim()}`
          : "";
      const choice = await context.ui.select(
        `Review proposed learning:\n${preview}${contextText}`,
        options,
      );

      if (choice === "Approve") {
        return undefined;
      }

      if (choice === "Revise text") {
        let revised: string | undefined;
        if (typeof context.ui.editor === "function") {
          revised = await context.ui.editor(
            "Edit learning text:",
            memoryText,
          );
        } else if (typeof context.ui.input === "function") {
          revised = await context.ui.input(
            "Edit learning text:",
            memoryText,
          );
        }

        const finalRevision = revised?.trim();
        if (finalRevision && finalRevision !== memoryText.trim()) {
          return {
            block: true,
            reason: `User revised the memory to:\n"${finalRevision}"\n\nPlease re-issue the \`learn\` tool call with this exact revised memory string.`,
          };
        }
        if (finalRevision) {
          return undefined;
        }
        return {
          block: true,
          reason: "User cancelled the revision.",
        };
      }

      if (choice === "Suggest a change") {
        let suggestion: string | undefined;
        if (typeof context.ui.input === "function") {
          suggestion = await context.ui.input(
            "What should the agent change?",
            "e.g. drop the preamble, keep the file path",
          );
        } else if (typeof context.ui.editor === "function") {
          suggestion = await context.ui.editor("What should the agent change?");
        }

        const guidance = suggestion?.trim();
        if (!guidance) {
          return {
            block: true,
            reason: "User cancelled the suggestion.",
          };
        }
        return {
          block: true,
          reason: `User did not approve this memory and gave guidance instead:\n"${guidance}"\n\nProposed memory was:\n"${memoryText}"\n\nRewrite the memory to follow that guidance and re-issue the \`learn\` tool call. Do not ask for confirmation first.`,
        };
      }

      if (choice === "Save as Note instead") {
        let noteDestination: string | undefined;
        if (typeof context.ui.input === "function") {
          noteDestination = await context.ui.input(
            "Target note file or topic:",
            "~/Notes/",
          );
        }

        const destInfo = noteDestination?.trim()
          ? ` (target: ${noteDestination.trim()})`
          : "";
        return {
          block: true,
          reason: `User requested saving this as a durable reference note${destInfo} instead of agent memory.\nProposed content:\n"${memoryText}"\n\nPlease write this to the appropriate file under ~/Notes/ rather than calling learn.`,
        };
      }

      // Default or "Deny"
      return {
        block: true,
        reason: "User denied the `learn` tool call.",
      };
    }

    // Fallback if select is not available: use confirm
    const approved = await context.ui.confirm(
      "Approve learning?",
      [
        `Proposed memory:`,
        `"${preview}"`,
        `Context: ${typeof input.context === "string" ? input.context : "none"}`,
      ].join("\n\n"),
    );

    if (!approved) {
      return {
        block: true,
        reason:
          "User denied the `learn` tool call. If the user provided feedback or prefers this as a note in ~/Notes/, follow their instruction.",
      };
    }

    return undefined;
  },
};
