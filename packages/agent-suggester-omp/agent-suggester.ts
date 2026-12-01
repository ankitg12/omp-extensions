// agent-suggester — periodic reorientation nudges for Oh My Pi (OMP)
//
// Injects a single high-signal question/quote at configurable intervals
// to break cognitive loops and shift perspective. No retrospection, no
// activity summary — just a nudge that invites a 30-second pause.
//
// Config: ~/.omp/agent/agent-suggester.yml
// {
//   "intervalMs": 600000,
//   "clockAlign": false,
//   "picker": "random",
//   "skipIfIdle": true,
//   "wrapWith": "🔄 **Suggestion** ...\n\n{item}\n\n*...*",
//   "items": [
//     "Are you solving the right problem, or optimizing the wrong one?",
//     "~/path/to/custom-mantra.md"
//   ],
//   "debug": false
// }
//
// Commands:
//   /suggester-pause  — pause for this session
//   /suggester-resume — resume after pause
//   /suggester-now    — fire immediately (followUp delivery)

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { readFileSync, existsSync, appendFileSync } from "fs";
import { join } from "path";
import { homedir } from "os";

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface SuggesterConfig {
	/**
	 * "timer" (default) — periodic wall-clock / session-relative steer (legacy behavior).
	 * "turn" — zero-extra-turn-cost reminder injected via before_agent_start message
	 *          right before the LLM processes the user's turn (cache-safe, no systemPrompt mutation).
	 * "both" — runs both turn-start injection and periodic timer steers.
	 */
	trigger: "timer" | "turn" | "both";
	/** For trigger="turn": inject on turn 1, then every Nth turn. Default: 1. */
	everyNTurns: number;
	/** For trigger="turn": show injected reminder in UI? Default: true (rendered distinctly as guidance sent to agent). */
	display: boolean;
	/** ms between nudges. Default: 600000 (10min). */
	intervalMs: number;
	/**
	 * false (default): session-relative — fires intervalMs after session start,
	 *   then every intervalMs from last fire.
	 * true: wall-clock alignment like agent-retro — fires at :00, :10, :20, etc.
	 */
	clockAlign: boolean;
	/** "random" (default) | "rotate" (round-robin) | "all" (all items as bullets) */
	picker: "random" | "rotate" | "all";
	/** Skip fire when no tool calls in segment. Default: true. */
	skipIfIdle: boolean;
	/** Template; {item} is replaced with the selected nudge. */
	wrapWith: string;
	/** Inline strings or ~/path (YAML frontmatter stripped). */
	items: string[];
	debug: boolean;
	/** Agent kinds that arm the timer (`ctx.agent.kind`). Default: ["main"] — subagents stay quiet. */
	agents: string[];
}

const DEFAULT_WRAP =
	"🔄 **Suggestion** — a 30-second pause invited\n\n{item}\n\n" +
	"*Before your next tool call, write one line: `SHIFT: <what changes>` or `KEEP: <why not>`.*";

const DEFAULT_TURN_WRAP = "As you work on this, keep in mind:\n{item}";

function loadConfig(log: (msg: string) => void): SuggesterConfig | null {
	const configPath = process.env.AGENT_SUGGESTER_CONFIG || join(homedir(), ".omp", "agent", "agent-suggester.yml");
	if (!existsSync(configPath)) {
		log(`config: ${configPath} not found — extension idle`);
		return null;
	}
	try {
		const parsed: unknown = Bun.YAML.parse(readFileSync(configPath, "utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			log(`config: ${configPath} root must be a YAML mapping — extension idle`);
			return null;
		}
		const raw = parsed as Record<string, any>;

		if (!Array.isArray(raw.items) || raw.items.length === 0) {
			log("config: 'items' must be a non-empty array — extension idle");
			return null;
		}
		if (raw.items.some((x: unknown) => typeof x !== "string" || !x)) {
			log("config: 'items' contains invalid entries — extension idle");
			return null;
		}

		const intervalMs = typeof raw.intervalMs === "number" && raw.intervalMs > 0
			? raw.intervalMs
			: 600_000;
		const trigger: "timer" | "turn" | "both" =
			raw.trigger === "turn" ? "turn" : raw.trigger === "both" ? "both" : "timer";
		const everyNTurns =
			typeof raw.everyNTurns === "number" && Number.isInteger(raw.everyNTurns) && raw.everyNTurns >= 0
				? raw.everyNTurns
				: 1;
		const display = raw.display !== false;
		const clockAlign = raw.clockAlign === true;
		const picker: "random" | "rotate" | "all" =
			raw.picker === "rotate" ? "rotate" : raw.picker === "all" ? "all" : "random";
		const skipIfIdle = raw.skipIfIdle !== false; // default true
		const wrapWith = typeof raw.wrapWith === "string" && raw.wrapWith
			? raw.wrapWith
			: trigger === "turn" || trigger === "both"
				? DEFAULT_TURN_WRAP
				: DEFAULT_WRAP;
		const debug = raw.debug === true;

		const agents = Array.isArray(raw.agents) ? raw.agents.map(String) : ["main"];
		return {
			trigger,
			everyNTurns,
			display,
			intervalMs,
			clockAlign,
			picker,
			skipIfIdle,
			wrapWith,
			items: raw.items as string[],
			debug,
			agents,
		};
	} catch (e: any) {
		log(`config: parse error — ${e.message}`);
		return null;
	}
}

// ---------------------------------------------------------------------------
// Scheduling helpers
// ---------------------------------------------------------------------------

const ONE_DAY_MS = 86_400_000;

function nextBoundary(intervalMs: number): number {
	if (intervalMs >= ONE_DAY_MS) {
		// Local midnight so daily intervals align to user's timezone.
		const d = new Date();
		d.setDate(d.getDate() + 1);
		d.setHours(0, 0, 0, 0);
		return d.getTime();
	}
	// Align to local clock boundaries, not UTC epoch multiples.
	// e.g. IST (UTC+5:30): UTC epoch multiples of 1hr fall at :30 IST, not :00.
	const tzOffsetMs = -new Date().getTimezoneOffset() * 60_000;
	const localNow = Date.now() + tzOffsetMs;
	return Math.ceil(localNow / intervalMs) * intervalMs - tzOffsetMs;
}

function resolveItem(raw: string): string {
	if (!raw.startsWith("~/")) return raw;
	const resolved = raw.replace(/^~/, homedir());
	if (existsSync(resolved)) {
		return readFileSync(resolved, "utf8")
			.replace(/^---[\s\S]*?---\n*/, "") // strip YAML frontmatter
			.trim();
	}
	return raw; // file not found — return as-is so caller sees the bad path
}

function fmtTime(ms: number): string {
	return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

const STATE_ENTRY_TYPE = "com.ankitg12.agent-suggester.state";

function isInternalAutomatedPrompt(prompt: unknown): boolean {
	if (typeof prompt !== "string") return false;
	const trimmed = prompt.trimStart();
	return trimmed.startsWith("<!-- session:") || trimmed.startsWith("NBW #");
}

function extractUserText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => !!b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
		.map(b => b.text)
		.join("\n");
}

function restoreTurnState(ctx: unknown): { turnCount: number; rotationIndex: number } {
	const sm = ctx && typeof ctx === "object" && "sessionManager" in ctx ? (ctx as any).sessionManager : undefined;
	const branch: unknown[] = typeof sm?.getBranch === "function" ? sm.getBranch() : [];
	let latest: { turnCount: number; rotationIndex: number } | null = null;
	let fallbackUserTurns = 0;
	for (const entry of branch) {
		if (!entry || typeof entry !== "object") continue;
		const e = entry as any;
		if (e.type === "custom" && e.customType === STATE_ENTRY_TYPE && e.data && typeof e.data === "object") {
			const tc = Number(e.data.turnCount);
			const ri = Number(e.data.rotationIndex);
			if (Number.isInteger(tc) && tc >= 0 && Number.isInteger(ri) && ri >= 0) {
				latest = { turnCount: tc, rotationIndex: ri };
			}
		} else if (e.type === "message" && e.message?.role === "user") {
			if (!isInternalAutomatedPrompt(extractUserText(e.message.content))) fallbackUserTurns++;
		}
	}
	return latest ?? { turnCount: fallbackUserTurns, rotationIndex: 0 };
}

export default function agentSuggester(pi: ExtensionAPI) {
	pi.setLabel("Agent Suggester");

	function wrapLine(text: string, maxWidth: number): string[] {
		if (maxWidth <= 4 || text.length <= maxWidth) return [text.slice(0, Math.max(1, maxWidth))];
		const out: string[] = [];
		let rest = text;
		while (rest.length > maxWidth) {
			let cut = rest.lastIndexOf(" ", maxWidth);
			if (cut <= 0) cut = maxWidth;
			out.push(rest.slice(0, cut));
			rest = rest.slice(cut).trimStart();
		}
		if (rest.length > 0) out.push(rest);
		return out;
	}

	pi.registerMessageRenderer?.("agent-suggester", (message, _options, theme) => {
		const rawText = typeof message.content === "string" ? message.content : JSON.stringify(message.content);
		const sourceLines = rawText.split("\n");
		return {
			render: (width: number) => {
				const innerWidth = Math.max(10, width - 2);
				const header = theme.fg("muted", "│ [agent-suggester → agent]".slice(0, width));
				const rows: string[] = [header];
				for (const line of sourceLines) {
					for (const chunk of wrapLine(line, innerWidth)) {
						rows.push(theme.fg("dim", `│ ${chunk}`));
					}
				}
				return rows;
			},
			isTranscriptBlockCompact: () => true,
		};
	});
	const LOG_FILE = join(homedir(), ".omp", "agent", "agent-suggester.log");
	function log(msg: string): void {
		const ts = new Date().toISOString();
		try { appendFileSync(LOG_FILE, `${ts} ${msg}\n`); } catch { }
	}

	const config = loadConfig(log);
	const dbg = config?.debug ? log : (_msg: string) => { };

	if (!config) {
		// loadConfig already logged the reason
		return;
	}

	const useTurn = config.trigger === "turn" || config.trigger === "both";
	const useTimer = config.trigger === "timer" || config.trigger === "both";

	dbg(
		`loaded: ${config.items.length} items, trigger=${config.trigger}, ` +
		(useTurn ? `everyNTurns=${config.everyNTurns}, display=${config.display}, ` : "") +
		(useTimer
			? `intervalMs=${config.intervalMs}, clockAlign=${config.clockAlign}, skipIfIdle=${config.skipIfIdle}, `
			: "") +
		`picker=${config.picker}`
	);

	// ── State ─────────────────────────────────────────────────────────────────
	let paused = false;
	let toolCallCount = 0;       // tool calls since last fire (for skipIfIdle gate)
	let rotationIndex = 0;       // for "rotate" picker; resets each session
	let turnCount = 0;           // user turns seen in this session (for trigger="turn")
	let timer: ReturnType<typeof setTimeout> | null = null;
	let nudgeJustFired = false;   // set in fire(); consumed in before_agent_start
	let savedDraft = "";      // editor text stashed across the nudge turn
	let cachedUI: any = null;    // UI ref so fire() can capture draft before sendUserMessage clears it
	let active = false;          // set by session_start when ctx.agent.kind is in config.agents
	let inAgentRun = false;      // true between agent_start and agent_end; filters mid-run steering batches

	function selectMessage(): { message: string; label: string } {
		if (config!.picker === "all") {
			const resolved = config!.items.map((raw) => `- ${resolveItem(raw)}`).join("\n");
			return {
				message: config!.wrapWith.replace("{item}", resolved),
				label: `all (${config!.items.length} items)`,
			};
		}
		let raw: string;
		if (config!.picker === "rotate") {
			const idx = rotationIndex % config!.items.length;
			raw = config!.items[idx];
			dbg(`pick: rotate → [${idx}] ${raw.slice(0, 80)}`);
			rotationIndex++;
		} else {
			const idx = Math.floor(Math.random() * config!.items.length);
			raw = config!.items[idx];
			dbg(`pick: random → [${idx}] ${raw.slice(0, 80)}`);
		}
		const item = resolveItem(raw);
		return {
			message: config!.wrapWith.replace("{item}", item),
			label: raw.slice(0, 80),
		};
	}

	// ── Scheduling ─────────────────────────────────────────────────────────────

	function scheduleNext(): void {
		if (timer) clearTimeout(timer);
		if (!active || !useTimer) return;
		let delay: number;
		if (config.clockAlign) {
			const boundary = nextBoundary(config.intervalMs);
			delay = Math.max(0, boundary - Date.now());
			dbg(`scheduleNext: clockAlign → next at ${fmtTime(boundary)} (in ${Math.round(delay / 60_000)}min)`);
		} else {
			delay = config.intervalMs;
			dbg(`scheduleNext: session-relative → in ${Math.round(delay / 60_000)}min`);
		}
		timer = setTimeout(fire, delay);
	}

	function fire(): void {
		if (paused) {
			dbg("fire: skipped (paused)");
			scheduleNext();
			return;
		}
		if (config.skipIfIdle && toolCallCount === 0) {
			dbg("fire: skipped (no tool calls since last fire — idle segment)");
			scheduleNext();
			return;
		}

		const callsInSegment = toolCallCount;
		toolCallCount = 0; // reset counter for next segment

		try {
			const { message, label } = selectMessage();

			nudgeJustFired = true;
			if (cachedUI) { savedDraft = cachedUI.getEditorText(); dbg(`editor draft pre-saved (${savedDraft.length} chars)`); }
			pi.sendUserMessage(message, { deliverAs: "steer" });
			log(`fired: ${callsInSegment} tool calls in segment | item: ${label}`);
		} catch (e: any) {
			nudgeJustFired = false;
			log(`fire error: ${e.message}`);
		}

		scheduleNext();
	}

	// ── Hooks ──────────────────────────────────────────────────────────────────

	// Count tool calls per segment for the skipIfIdle gate.
	pi.on("tool_call", () => {
		toolCallCount++;
	});

	// Cache UI ref for timer mode, and inject zero-extra-turn guidance in turn mode.
	pi.on("before_agent_start", (event, ctx) => {
		if (ctx.hasUI) cachedUI = ctx.ui;
		if (nudgeJustFired) {
			nudgeJustFired = false;
			// Draft already captured in fire() before sendUserMessage.
			return;
		}
		if (!useTurn || !active || paused) return;
		if (config.everyNTurns === 0) {
			dbg("turn: disabled (everyNTurns=0)");
			return;
		}
		if (inAgentRun) {
			dbg("turn: skipped (mid-run steering/follow-up batch)");
			return;
		}
		if (event && typeof event === "object" && "reason" in event && event.reason === "revive") {
			dbg("turn: skipped (revive)");
			return;
		}
		const prompt = event && typeof event === "object" && "prompt" in event ? event.prompt : undefined;
		if (isInternalAutomatedPrompt(prompt)) {
			dbg("turn: skipped (internal retro/NBW prompt)");
			return;
		}
		turnCount++;
		if ((turnCount - 1) % config.everyNTurns !== 0) {
			pi.appendEntry?.(STATE_ENTRY_TYPE, { turnCount, rotationIndex });
			dbg(`turn: skipped (turn ${turnCount}, everyNTurns=${config.everyNTurns})`);
			return;
		}
		try {
			const { message, label } = selectMessage();
			pi.appendEntry?.(STATE_ENTRY_TYPE, { turnCount, rotationIndex });
			log(`turn ${turnCount}: injected before_agent_start | item: ${label}`);
			return {
				message: {
					customType: "agent-suggester",
					content: message,
					display: config.display,
				},
			};
		} catch (e: unknown) {
			log(`turn error: ${e instanceof Error ? e.message : String(e)}`);
			return;
		}
	});

	// A submitted draft must not be restored later as if it were still unsent.
	pi.on("input", (event) => {
		if (savedDraft && event.text.includes(savedDraft.trim())) {
			dbg(`editor draft dropped: user submitted it (${savedDraft.length} chars)`);
			savedDraft = "";
		}
	});

	pi.on("agent_start", () => {
		inAgentRun = true;
	});

	// Restore the draft after the nudge turn, but never over text the user
	// typed or dictated in the meantime.
	pi.on("agent_end", (_event, ctx) => {
		inAgentRun = false;
		if (!savedDraft || !ctx.hasUI) return;
		const current = ctx.ui.getEditorText();
		if (current.trim()) {
			dbg(`editor draft restore skipped: editor has ${current.length} chars`);
		} else {
			ctx.ui.setEditorText(savedDraft);
			dbg(`editor draft restored (${savedDraft.length} chars)`);
		}
		savedDraft = "";
	});

	// Sleep wakeup detector: setInterval freezes during sleep but Date.now() jumps.
	// If the real-time delta between ticks exceeds 2× the poll interval,
	// we woke from sleep and must reschedule the stale timer.
	const SLEEP_POLL_MS = 10_000;
	let lastTick = Date.now();
	const sleepWatcher = setInterval(() => {
		const now = Date.now();
		if (now - lastTick > SLEEP_POLL_MS * 2) {
			dbg(`wakeup detected (${Math.round((now - lastTick) / 1000)}s gap) — rescheduling`);
			if (useTimer) scheduleNext();
		}
		lastTick = now;
	}, SLEEP_POLL_MS);

	pi.on("session_start", (_event, ctx) => {
		const kind = ctx.agent?.kind ?? "main";
		active = config.agents.includes(kind);
		if (!active) {
			log(`session_start — agent kind '${kind}' not in agents [${config.agents.join(", ")}] — idle`);
			return;
		}
		toolCallCount = 0;
		const restored = restoreTurnState(ctx);
		rotationIndex = restored.rotationIndex;
		turnCount = restored.turnCount;
		inAgentRun = false;
		if (useTurn) {
			if (config.everyNTurns === 0) {
				log("session_start — turn-start guidance disabled (everyNTurns=0)");
			} else {
				log(`session_start — armed turn-start guidance (everyNTurns=${config.everyNTurns}, picker=${config.picker}, turnCount=${turnCount})`);
			}
		}
		if (useTimer) {
			log("session_start — armed timer");
			scheduleNext();
		}
	});

	for (const navEvent of ["session_switch", "session_branch", "session_tree"] as const) {
		pi.on(navEvent, (_event, ctx) => {
			inAgentRun = false;
			const restored = restoreTurnState(ctx);
			turnCount = restored.turnCount;
			rotationIndex = restored.rotationIndex;
		});
	}

	pi.on("session_clear", () => {
		inAgentRun = false;
		turnCount = 0;
		rotationIndex = 0;
	});

	pi.on("session_shutdown", () => {
		inAgentRun = false;
		dbg("session_shutdown — clearing timer");
		clearInterval(sleepWatcher);
		if (timer) clearTimeout(timer);
		timer = null;
	});

	// ── Commands ───────────────────────────────────────────────────────────────

	pi.registerCommand("suggester-pause", {
		description: "Pause all suggestions for this session",
		handler: (_args, ctx) => {
			paused = true;
			ctx.ui.notify("Suggestions paused for this session", "info");
			log("paused by user");
		},
	});

	pi.registerCommand("suggester-resume", {
		description: "Resume suggestions after /suggester-pause",
		handler: (_args, ctx) => {
			paused = false;
			ctx.ui.notify("Suggestions resumed", "info");
			log("resumed by user");
		},
	});

	pi.registerCommand("suggester-now", {
		description: "Fire a suggestion immediately (bypasses timer and idle check)",
		handler: (_args, _ctx) => {
			const { message, label } = selectMessage();
			// "followUp" fires right after this command turn ends — no wait for next input.
			pi.sendUserMessage(message, { deliverAs: "steer" });
			log(`suggester-now fired: ${label}`);
		},
	});
}
