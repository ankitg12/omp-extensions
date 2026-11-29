import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

const modes = ["head", "stride"];
export type Mode = "head" | "stride";
export type Limits = { maxLines: number; maxPreviewChars: number; mode: Mode; before: number; after: number; longLines?: "preserve" | "wrap" | "truncate"; lineWidth?: number; allowAgentMode?: boolean };
const defaults: Limits = { maxLines: 10, maxPreviewChars: 2000, mode: "head", before: 0, after: 0 };
const xdgConfig = process.env.XDG_CONFIG_HOME;
const configPath = join(xdgConfig && isAbsolute(xdgConfig) ? xdgConfig : join(homedir(), ".config"), "omp", "tool-output-lines.json");

export async function loadLimits(path = configPath, toolName = "") {
  try {
    const config = JSON.parse(await readFile(path, "utf8"));
    const valid = (value: unknown, min: number) => Number.isSafeInteger(value) && (value as number) >= min;
    const global = { maxLines: config.maxLines, maxPreviewChars: config.maxPreviewChars, mode: config.mode ?? "head", before: config.before ?? 0, after: config.after ?? 0, ...(config.longLines !== undefined ? { longLines: config.longLines } : {}), ...(config.lineWidth !== undefined ? { lineWidth: config.lineWidth } : {}), ...(config.allowAgentMode !== undefined ? { allowAgentMode: config.allowAgentMode } : {}) };
    if (!valid(global.maxLines, 2) || !valid(global.maxPreviewChars, 1) || !modes.includes(global.mode) || !valid(global.before, 0) || !valid(global.after, 0)) throw new Error("invalid defaults");
    if ((global.longLines !== undefined && !["preserve", "wrap", "truncate"].includes(global.longLines)) || (global.lineWidth !== undefined && !valid(global.lineWidth, 1))) throw new Error("invalid long-line limits");
    if (global.allowAgentMode !== undefined && typeof global.allowAgentMode !== "boolean") throw new Error("invalid agent mode permission");
    if (config.tools !== undefined && (!config.tools || typeof config.tools !== "object" || Array.isArray(config.tools))) throw new Error("invalid tools");
    for (const override of Object.values(config.tools ?? {})) {
      if (!override || typeof override !== "object" || Array.isArray(override)) throw new Error("invalid tool override");
      const limits = override as { maxLines?: unknown; maxPreviewChars?: unknown; mode?: unknown; before?: unknown; after?: unknown; longLines?: unknown; lineWidth?: unknown; allowAgentMode?: unknown };
      if ((limits.maxLines !== undefined && !valid(limits.maxLines, 2)) || (limits.maxPreviewChars !== undefined && !valid(limits.maxPreviewChars, 1)) || (limits.mode !== undefined && !modes.includes(limits.mode as string)) || (limits.before !== undefined && !valid(limits.before, 0)) || (limits.after !== undefined && !valid(limits.after, 0))) throw new Error("invalid tool limits");
      if ((limits.longLines !== undefined && !["preserve", "wrap", "truncate"].includes(limits.longLines as string)) || (limits.lineWidth !== undefined && !valid(limits.lineWidth, 1))) throw new Error("invalid tool long-line limits");
      if (limits.allowAgentMode !== undefined && typeof limits.allowAgentMode !== "boolean") throw new Error("invalid tool agent mode permission");
    }
    return { ...global, ...(config.tools?.[toolName] ?? {}) } as Limits;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`tool-output-lines: invalid config ${path}; using defaults`);
    return defaults;
  }
}

type Block = { type: string; text?: string; [key: string]: unknown };
export type Result = { toolName: string; toolCallId?: string; content: Block[]; details?: Record<string, unknown>; input?: { path?: unknown; file_path?: unknown } };
export type Context = { sessionManager: { saveArtifact(text: string, toolType: string): Promise<string | undefined> } };

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const terminalWidth = (text: string) => Bun.stringWidth(text.replaceAll("\t", "   "), { countAnsiEscapeCodes: false });

function visualRows(text: string, limits: Limits) {
  const width = limits.lineWidth ?? 120;
  return text.split(/\r?\n/).reduce((sum, line) => sum + (limits.longLines === "wrap" ? Math.max(1, Math.ceil(terminalWidth(line) / width)) : 1), 0);
}

function visualPreview(text: string, limits: Limits, budget: number) {
  if (budget <= 0) return "";
  const width = limits.lineWidth ?? 120;
  let rows = 0;
  const result: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (rows >= budget) break;
    if (limits.longLines === "preserve") {
      result.push(line);
      rows++;
      continue;
    }
    const lineWidth = terminalWidth(line);
    const available = limits.longLines === "truncate" ? width : (budget - rows) * width;
    if (lineWidth <= available) {
      result.push(line);
      rows += limits.longLines === "truncate" ? 1 : Math.max(1, Math.ceil(lineWidth / width));
      continue;
    }
    const cap = Math.max(0, available - (limits.longLines === "truncate" ? 1 : 0));
    let used = 0;
    let end = 0;
    for (const part of graphemes.segment(line)) {
      const partWidth = terminalWidth(part.segment);
      if (used + partWidth > cap) break;
      used += partWidth;
      end = part.index + part.segment.length;
    }
    result.push(line.slice(0, end) + (limits.longLines === "truncate" ? "…" : ""));
    rows += limits.longLines === "truncate" ? 1 : Math.max(1, Math.ceil(used / width));
    if (limits.longLines === "wrap") break;
  }
  return result.join("\n").slice(0, limits.maxPreviewChars);
}

// Evenly spaced sample points (first and last included), each with `before`/`after` context lines
// like grep -B/-A. Each line carries its original number. Total stays within maxLines - 1.
function sample(lines: string[], limits: Limits, startLine = 1, raw = false) {
  const first = /^\[Skill file: .*\]$/.test(lines[0] ?? "") ? 1 : 0;
  const numbered = !raw && /^\s*\d+\|/.test(lines[first] ?? "");
  const budget = limits.maxLines - 1;
  const build = (points: number, before: number, after: number) => {
    const keep = new Set<number>();
    for (let p = 0; p < points; p++) {
      const center = Math.round((p * (lines.length - 1)) / (points - 1));
      for (let i = Math.max(0, center - before); i <= Math.min(lines.length - 1, center + after); i++) keep.add(i);
    }
    const picked = [...keep].sort((a, b) => a - b);
    return { picked, text: picked.map(i => (numbered || i < first ? lines[i] : `${i + startLine}| ${lines[i]}`)).join("\n") };
  };
  const before = limits.before ?? 0;
  const after = limits.after ?? 0;
  let points = Math.max(2, Math.floor((budget + before + after) / (1 + before + after)));
  let out = build(points, before, after);
  while ((out.picked.length > budget || out.text.length > limits.maxPreviewChars) && points > 2) out = build(--points, before, after);
  if (out.picked.length > budget) out = build(2, 0, 0);
  return { ...out, text: out.text.slice(0, limits.maxPreviewChars) };
}

function matchingReadDisplay(event: Result, text: string) {
  const display = event.details?.displayContent;
  if (event.toolName !== "read" || !display || typeof display !== "object" || !("text" in display) || typeof display.text !== "string") return;
  const { lineNumbers: _lineNumbers, ...rest } = display as Record<string, unknown>;
  return { ...event.details, contentType: "text/plain", displayContent: { ...rest, startLine: 1, text } };
}

export async function limitResult(event: Result, ctx: Context, limits: Limits = defaults, explicitMode = false) {
  const text = event.content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
  const originalDisplay = () => {
    const details = matchingReadDisplay(event, text);
    return details ? { content: event.content, details } : undefined;
  };
  const allLines = text.split(/\r?\n/);
  const selector = event.toolName === "read" ? String(event.input?.path ?? event.input?.file_path ?? "").replace(/^[A-Za-z]:/, "").match(/(?::raw)?:(\d+)(?:-(\d+)|\+(\d+))(?::raw)?$|(?::raw:(\d+)|(\d+):raw)$/) : null;
  const explicitInLimit = selector !== null && (selector[1] ? selector[2] ? Number(selector[2]) - Number(selector[1]) + 1 : Number(selector[3]) : 1) <= limits.maxLines + 1;
  const rawSelector = event.toolName === "read" && /(?:^|:)raw(?::|$)/.test(String(event.input?.path ?? event.input?.file_path ?? ""));
  const effectiveLimits = !explicitMode && (!limits.allowAgentMode || rawSelector) && explicitInLimit && limits.longLines === "truncate" ? { ...limits, longLines: "wrap" as const } : limits;
  const longLineChanged = effectiveLimits.longLines === "truncate" && allLines.some(line => terminalWidth(line) > (effectiveLimits.lineWidth ?? 120));
  if (visualRows(text, effectiveLimits) <= effectiveLimits.maxLines && text.length <= effectiveLimits.maxPreviewChars && !longLineChanged) return originalDisplay();
  const candidate = event.toolName === "read" ? allLines.at(-1)?.match(/^\[Showing lines .+ of (\d+); (\d+) middle lines \([^\]]+\) elided\..*Read (?:local:\/\/([^\s.\]]+)\.log|artifact:\/\/([^\s\]]+)) for full output\]$/) : null;
  const candidateId = candidate?.[3] ?? candidate?.[4];
  const meta = event.details?.meta;
  const truncation = meta && typeof meta === "object" && "truncation" in meta ? meta.truncation : undefined;
  const footer = candidate && truncation && typeof truncation === "object" && "artifactId" in truncation && truncation.artifactId === candidateId ? candidate : null;
  const page = event.toolName === "read" ? allLines.at(-1)?.match(/^\[Showing lines (\d+)-(\d+) of (\d+) \([^\]]+ limit\)\. Use :(\d+) to continue\]$/) : null;
  const pageMeta = truncation && typeof truncation === "object" && "shownRange" in truncation && typeof truncation.shownRange === "object" && truncation.shownRange && "start" in truncation.shownRange && "end" in truncation.shownRange ? truncation.shownRange : undefined;
  const continuation = page && pageMeta && pageMeta.start === Number(page[1]) && pageMeta.end === Number(page[2]) && "totalLines" in truncation && truncation.totalLines === Number(page[3]) && "nextOffset" in truncation && truncation.nextOffset === Number(page[4]) ? page : null;
  const lines = footer || continuation ? allLines.slice(0, -1) : allLines;
  // An explicit range within the limit is a request for exact lines; OMP adds context lines and a footer around it.
  if (explicitInLimit && text.length <= limits.maxPreviewChars && (limits.longLines === undefined || limits.longLines === "preserve")) return originalDisplay();

  const path = event.input?.path ?? event.input?.file_path;
  const raw = typeof path === "string" && /(?:^|:)raw(?::|$)/.test(path);
  const rawRange = raw && typeof path === "string" ? path.match(/(?::raw)?:(\d+)(?:-\d+|\+\d+)(?::raw)?$/) : null;
  const startLine = event.toolName === "read" && rawRange ? Number(rawRange[1]) : 1;
  let id: string | undefined = footer ? candidateId : undefined;
  try {
    const first = /^\[Skill file: .*\]$/.test(lines[0] ?? "") ? 1 : 0;
    const plain = event.toolName === "read" && !raw && /^\s*\d+\|/.test(lines[first] ?? "") ? lines.map((line, i) => i < first ? line : line.replace(/^\s*\d+(?:-\d+)?\|/, "")).join("\n") : text;
    if (!id) id = await ctx.sessionManager.saveArtifact(plain, "tool-output");
  } catch {
    return;
  }
  if (id === undefined) return;

  const spillUri = `local://${id}.log`;
  const sampled = limits.mode === "stride" && !explicitInLimit && lines.length > 2 ? sample(lines, limits, startLine, raw) : undefined;
  const widthMode = effectiveLimits.longLines && effectiveLimits.longLines !== "preserve";
  const buildNotice = (shown?: number) => {
    const sampling = sampled
      ? `sampled ${sampled.picked.length}/${lines.length} lines`
      : shown !== undefined && shown < lines.length
        ? `showed ${shown}/${lines.length} lines`
        : `${lines.length} lines`;
    const base = footer
      ? `[${sampling} · OMP omitted ${footer[2]} of ${footer[1]} source lines · full output: ${spillUri}]`
      : continuation ? `[${sampling} · OMP showed ${continuation[1]}-${continuation[2]} of ${continuation[3]} source lines · continue source at :${continuation[4]} · partial result: ${spillUri}]`
      : sampled ? `[${sampling} · ${spillUri}]` : `[${sampling} · full output: ${spillUri}]`;
    return widthMode && !footer && !continuation && visualRows(base, { ...effectiveLimits, longLines: "wrap" }) >= limits.maxLines ? spillUri : base;
  };
  let notice = buildNotice();
  let noticeRows = widthMode ? visualRows(notice, { ...effectiveLimits, longLines: "wrap" }) : 1;
  let preview = widthMode
    ? visualPreview(sampled ? sampled.text : lines.join("\n"), effectiveLimits, Math.max(0, effectiveLimits.maxLines - noticeRows))
    : sampled ? sampled.text : lines.slice(0, limits.maxLines - 1).join("\n").slice(0, limits.maxPreviewChars);
  if (widthMode && !sampled) {
    const shown = preview === "" ? 0 : preview.split("\n").length;
    const nextNotice = buildNotice(shown);
    if (nextNotice !== notice) {
      notice = nextNotice;
      const nextRows = visualRows(notice, { ...effectiveLimits, longLines: "wrap" });
      if (nextRows !== noticeRows) {
        noticeRows = nextRows;
        preview = visualPreview(lines.join("\n"), effectiveLimits, Math.max(0, effectiveLimits.maxLines - noticeRows));
        notice = buildNotice(preview === "" ? 0 : preview.split("\n").length);
      }
    }
  }
  const nonText = event.content.filter(block => block.type !== "text");
  const details = event.details ? { ...event.details } : undefined;
  if (details && event.toolName === "read") {
    if ((footer || continuation) && details.meta && typeof details.meta === "object" && "truncation" in details.meta) {
      const { truncation: _truncation, ...meta } = details.meta;
      details.meta = meta;
    }
    const display = details.displayContent;
    if (display && typeof display === "object" && "text" in display && typeof display.text === "string") {
      // Show the exact text the model receives, line-number prefixes included, so a regression is visible.
      const { lineNumbers: _gutter, ...rest } = display as Record<string, unknown>;
      details.displayContent = { ...rest, startLine: 1, text: `${preview}${preview ? "\n" : ""}${notice}` };
      details.contentType = "text/plain"; // Markdown rendering would join the `N|` lines into paragraphs.
    }
    if (typeof path === "string" && /^(?:artifact|local):\/\//.test(path)) delete details.resolvedPath;
  }
  if (details && ["grep", "ast_grep", "ast_edit"].includes(event.toolName) && typeof details.displayContent === "string") {
    const visible = widthMode ? visualPreview(details.displayContent, effectiveLimits, Math.max(0, effectiveLimits.maxLines - noticeRows)) : details.displayContent.split(/\r?\n/).slice(0, limits.maxLines - 1).join("\n").slice(0, limits.maxPreviewChars);
    details.displayContent = `${visible}${visible ? "\n" : ""}${notice}`;
  }
  if (details && event.toolName === "glob" && Array.isArray(details.files)) {
    delete details.fileCount;
    delete details.files;
    details.truncated = true;
  }
  if (details && event.toolName === "task" && Array.isArray(details.results)) {
    let remainingLines = Math.max(0, limits.maxLines - (widthMode ? noticeRows : 1));
    let remainingChars = limits.maxPreviewChars;
    let noticeAdded = false;
    details.results = details.results.map((item: unknown) => {
      if (!item || typeof item !== "object" || !("output" in item) || typeof item.output !== "string") return item;
      const visible = widthMode ? visualPreview(item.output, { ...limits, maxPreviewChars: remainingChars }, remainingLines) : item.output.split(/\r?\n/).slice(0, remainingLines).join("\n").slice(0, remainingChars);
      remainingLines -= visible ? visualRows(visible, limits) : 0;
      remainingChars -= visible.length;
      const shortened = visible !== item.output;
      const output = shortened && !noticeAdded ? `${visible}${visible ? "\n" : ""}${notice}` : visible;
      if (shortened) noticeAdded = true;
      return { ...item, output };
    });
  }
  if (details && event.toolName === "eval" && Array.isArray(details.cells)) {
    let remainingLines = Math.max(0, limits.maxLines - (widthMode ? noticeRows : 1));
    let remainingChars = limits.maxPreviewChars;
    let noticeAdded = false;
    details.cells = details.cells.map((cell: unknown) => {
      if (!cell || typeof cell !== "object" || !("output" in cell) || typeof cell.output !== "string") return cell;
      const visible = widthMode ? visualPreview(cell.output, { ...limits, maxPreviewChars: remainingChars }, remainingLines) : cell.output.split(/\r?\n/).slice(0, remainingLines).join("\n").slice(0, remainingChars);
      remainingLines -= visible ? visualRows(visible, limits) : 0;
      remainingChars -= visible.length;
      const shortened = visible !== cell.output;
      const output = shortened && !noticeAdded ? `${visible}${visible ? "\n" : ""}${notice}` : visible;
      if (shortened) noticeAdded = true;
      return { ...cell, output, views: [] };
    });
  }
  return { content: [{ type: "text", text: `${preview}${preview ? "\n" : ""}${notice}` }, ...nonText], ...(details ? { details } : {}) };
}

export type Override = { off: boolean; maxLines?: number; mode?: Mode; before?: number; after?: number };

export function parseCommand(args: string, current: Override): { next: Override; message: string } {
  const arg = args.trim().toLowerCase();
  const describe = (o: Override) => (o.off ? "off (no truncation)" : [o.maxLines && `maxLines=${o.maxLines}`, o.mode && `mode=${o.mode}`, o.before !== undefined && `before=${o.before}`, o.after !== undefined && `after=${o.after}`].filter(Boolean).join(" ") || "config file limits");
  if (arg === "" || arg === "status") return { next: current, message: `tool-output-lines: ${describe(current)}` };
  if (arg === "off") return { next: { off: true }, message: "tool-output-lines: off for this session" };
  if (arg === "on" || arg === "reset") return { next: { off: false }, message: "tool-output-lines: config file limits restored" };
  const next: Override = { ...current, off: false };
  for (const token of arg.split(/\s+/)) {
    const [key, value = ""] = token.split("=");
    const count = Number(value);
    if (token === "stride" || token === "head") next.mode = token;
    else if (/^\d+$/.test(token) && Number(token) >= 2) next.maxLines = Number(token);
    else if (["before", "after", "context"].includes(key) && /^\d+$/.test(value)) {
      if (key !== "after") next.before = count;
      if (key !== "before") next.after = count;
    } else return { next: current, message: "usage: /tool-lines [|status|off|on|reset|head|stride|<lines >= 2>|before=N|after=N|context=N]" };
  }
  return { next, message: `tool-output-lines: ${describe(next)} for this session` };
}

const exactReadNote = (maxLines: number) =>
  `Tool results may be shortened by line or character limits. To see exact source lines, request a read range of at most ${maxLines} lines: \`read <path>:START-END\`, or \`read local://ID.log:START-END\` for a saved result. Long lines can still be shortened, including in explicit ranges.`;

const strideNote = [
  "Tool results longer than the limit may arrive as an evenly spaced sample of lines (each sample point may carry a few context lines), not a contiguous block.",
  "Sampled lines start with their original line numbers; the result ends with a [sampled K/N lines · local://ID.log] notice. A visual-width limit can shorten the sample, including its last line.",
  "Do not assume skipped lines are empty or irrelevant. For read results, use original source line numbers with the original path (`read <path>:START-END`); saved-result line numbers in `local://ID.log` are offsets in the saved output and may not match source lines. For other tools, zoom in with `read local://ID.log:START-END`.",
].join(" ");

type Pi = {
  on(name: "tool_call", handler: (event: { toolName: string; toolCallId: string; input: Record<string, unknown> }, ctx: { cwd: string }) => Promise<unknown>): void;
  on(name: "tool_result", handler: (event: Result, ctx: Context) => Promise<unknown>): void;
  on(name: "before_agent_start", handler: (event: { systemPrompt?: unknown }) => Promise<unknown>): void;
  registerCommand?: (name: string, def: { description?: string; handler: (args: string, ctx: { ui: { notify(message: string, level?: string): void } }) => Promise<void> }) => void;
};

export default function toolOutputLines(pi: Pi, settingsPath = configPath) {
  let override: Override = { off: false };
  const lastSettings = new Map<string, string>();
  const readModes = new Map<string, "wrap" | "truncate">();
  pi.on("tool_call", async (event, ctx) => {
    if (event.toolName !== "read") return;
    const path = event.input.path;
    if (typeof path !== "string") return;
    const match = path.match(/^(.*):(wrap|truncate)$/);
    if (!match || !match[1]) return;
    if (!/^[a-z][a-z\d+.-]*:\/\//i.test(path)) {
      const literal = path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path;
      try { if ((await stat(resolve(ctx.cwd, literal))).isFile()) return; } catch {}
    }
    const limits = await loadLimits(settingsPath, "read");
    if (!limits.allowAgentMode || override.off) return { block: true, reason: "Per-read output modes are disabled by the human configuration." };
    readModes.set(event.toolCallId, match[2] as "wrap" | "truncate");
    return { input: { ...event.input, path: match[1] } };
  });
  pi.on("tool_result", async (event, ctx) => {
    const limits = await loadLimits(settingsPath, event.toolName);
    if (override.maxLines) limits.maxLines = override.maxLines;
    if (override.mode) limits.mode = override.mode;
    if (override.before !== undefined) limits.before = override.before;
    if (override.after !== undefined) limits.after = override.after;
    const settings = override.off ? "off" : `maxLines=${limits.maxLines}, maxPreviewChars=${limits.maxPreviewChars}, mode=${limits.mode}, longLines=${limits.longLines ?? "preserve"}, lineWidth=${limits.lineWidth ?? 120}, before=${limits.before}, after=${limits.after}, allowAgentMode=${limits.allowAgentMode ?? false}`;
    const changed = lastSettings.get(event.toolName) !== settings;
    lastSettings.set(event.toolName, settings);
    const selectedMode = event.toolCallId ? readModes.get(event.toolCallId) : undefined;
    if (event.toolCallId) readModes.delete(event.toolCallId);
    const activeMode = limits.allowAgentMode ? selectedMode : undefined;
    if (activeMode) limits.longLines = activeMode;
    const result = override.off ? undefined : await limitResult(event, ctx, limits, activeMode !== undefined);
    const choices = event.toolName === "read" && limits.allowAgentMode && !override.off ? " Append :wrap or :truncate to the read path to choose this call's mode; the configured budgets still apply." : "";
    return changed ? { ...result, additionalContext: `tool-output-lines settings for ${event.toolName}: ${settings}.${choices}` } : result;
  });
  pi.on("before_agent_start", async event => {
    if (override.off) return;
    const isString = typeof event.systemPrompt === "string";
    const isArray = Array.isArray(event.systemPrompt) && event.systemPrompt.every(part => typeof part === "string");
    if (!isString && !isArray) return;
    const sampling = (mode: unknown) => mode === "stride";
    let stride = sampling(override.mode);
    if (!stride && override.mode === undefined) {
      try {
        const config = JSON.parse(await readFile(settingsPath, "utf8"));
        stride = sampling(config.mode) || Object.values(config.tools ?? {}).some(tool => !!tool && typeof tool === "object" && "mode" in tool && sampling(tool.mode));
      } catch {}
    }
    const { maxLines, allowAgentMode } = await loadLimits(settingsPath, "read");
    const longLineGuidance = allowAgentMode
      ? "To choose the output mode for one read, append :wrap or :truncate to its path; both obey the configured visual budget. Use :wrap on a short explicit range to see full long lines."
      : "For long lines, request a shorter explicit read range: it uses the visual-row budget rather than per-line truncation.";
    const note = `${exactReadNote(maxLines)} ${longLineGuidance} A line that exceeds the budget still needs character slicing by another authorized method.${stride ? `\n\n${strideNote}` : ""}`;
    return { systemPrompt: isArray ? [...(event.systemPrompt as string[]), note] : `${event.systemPrompt}\n\n${note}` };
  });
  pi.registerCommand?.("tool-lines", {
    description: "Session tool-output limit: status | off | on | head | stride | <lines>",
    handler: async (args, ctx) => {
      const { next, message } = parseCommand(args, override);
      override = next;
      ctx.ui.notify(message, "info");
    },
  });
}
