// form-marker.ts — publish "an approval form is open" to the desktop.
//
// Why: Voxtype types dictation with ydotool into the focused window. While an
// admission form (select/confirm/input/editor) is open, the form has focus, so
// dictated text lands in the form as keystrokes and can answer it by accident.
// Each session holds its own marker under $XDG_RUNTIME_DIR/omp-forms/<pid>
// with PID and pane identity (TERN_PANE / TMUX_PANE / TERM_PROGRAM) so
// ~/tools/voxtype-wait-break only blocks dictation targeting that focused pane.

import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExtensionContext, ExtensionUI } from "./types";

const FORM_METHODS: Record<string, true> = { confirm: true, select: true, input: true, editor: true };

export interface FormMarkerEnv {
  TERN_PANE?: string;
  TMUX_PANE?: string;
  TERM_PROGRAM?: string;
}

export function formMarkerDir(): string {
  return join(process.env.XDG_RUNTIME_DIR || "/tmp", "omp-forms");
}

export function formMarkerPath(pid = process.pid): string {
  return join(formMarkerDir(), String(pid));
}

function markerContent(env: FormMarkerEnv = process.env): string {
  const lines = [`pid=${process.pid}`];
  if (env.TERN_PANE) lines.push(`tern_pane=${env.TERN_PANE}`);
  if (env.TMUX_PANE) lines.push(`tmux_pane=${env.TMUX_PANE}`);
  if (env.TERM_PROGRAM) lines.push(`term_program=${env.TERM_PROGRAM}`);
  return `${lines.join("\n")}\n`;
}

const openByPath = new Map<string, number>();

process.once("exit", () => {
  for (const path of openByPath.keys()) {
    try { unlinkSync(path); } catch { /* already gone */ }
  }
  openByPath.clear();
});

function acquire(path: string, env: FormMarkerEnv = process.env): void {
  const count = openByPath.get(path) ?? 0;
  openByPath.set(path, count + 1);
  if (count === 0) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, markerContent(env));
    } catch { /* best effort */ }
  }
}

function release(path: string): void {
  const next = (openByPath.get(path) ?? 1) - 1;
  if (next <= 0) {
    openByPath.delete(path);
    try { unlinkSync(path); } catch { /* already gone */ }
  } else {
    openByPath.set(path, next);
  }
}

/** Wrap a UI so every form call holds the marker for its whole lifetime. */
export function markFormsOpen(ui: ExtensionUI, path = formMarkerPath(), env: FormMarkerEnv = process.env): ExtensionUI {
  return new Proxy(ui, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function" || !FORM_METHODS[String(prop)]) return value;
      return async (...args: unknown[]) => {
        acquire(path, env);
        try {
          return await value.apply(target, args);
        } finally {
          release(path);
        }
      };
    },
  });
}

/** Same context, with `ui` replaced by the marking wrapper. */
export function withFormMarker(context: ExtensionContext, path?: string, env?: FormMarkerEnv): ExtensionContext {
  if (!context?.ui) return context;
  const ui = markFormsOpen(context.ui, path, env);
  return new Proxy(context, {
    get(target, prop, receiver) {
      return prop === "ui" ? ui : Reflect.get(target, prop, receiver);
    },
  });
}
