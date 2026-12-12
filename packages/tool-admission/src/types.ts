// Shared admission types. Consolidated across managed-skill-admission,
// subagent-admission, and the new learn admission gate.

export interface ToolCallEvent {
  type?: "tool_call";
  toolName?: string;
  toolCallId?: string;
  input?: Record<string, unknown>;
}

export interface ToolCallDecision {
  block?: boolean;
  reason?: string;
  input?: Record<string, unknown>;
}

export interface ExtensionUISelectOption {
  label: string;
  description?: string;
}

export type ExtensionUISelectItem = string | ExtensionUISelectOption;

export interface ExtensionUI {
  confirm(title: string, message: string): Promise<boolean>;
  select?(
    title: string,
    options: ExtensionUISelectItem[],
  ): Promise<string | undefined>;
  input?(title: string, placeholder?: string): Promise<string | undefined>;
  editor?(title: string, initial?: string): Promise<string | undefined>;
  notify?(message: string, level?: "info" | "warning" | "error"): void;
  approve?(prompt: { compact: string; full: string }): Promise<"once" | "session" | "deny" | object>;
  setStatus?(key: string, text: string | undefined): void;
}

export interface ExtensionContext {
  hasUI: boolean;
  ui: ExtensionUI;
}

export interface AdmissionRule {
  toolName: string;
  handle(
    event: ToolCallEvent,
    context: ExtensionContext,
  ): Promise<ToolCallDecision | undefined>;
}

export interface ExtensionApi {
  on(
    event: "tool_call",
    handler: (
      event: ToolCallEvent,
      context: ExtensionContext,
    ) => Promise<ToolCallDecision | undefined>,
  ): void;
  on(
    event: "input" | "before_agent_start" | "tool_result" | "agent_end" | "session_start" | "session_switch",
    handler: (event: Record<string, unknown>, context: ExtensionContext) => unknown,
  ): void;
  registerCommand?(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: ExtensionContext) => Promise<void> | void;
    },
  ): void;
  registerShortcut?(
    shortcut: string,
    options: {
      description?: string;
      handler: (ctx: ExtensionContext) => Promise<void> | void;
    },
  ): void;
}
