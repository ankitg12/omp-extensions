// net-latency-omp — gateway + internet RTT as a colorful widget above the editor.
//
// Same visual vocabulary as kajeagentspi/omp-throughput: theme colors,
// block sparklines, live gauges. Two legs, one row each:
//   gw  ▕████▏   4ms  · local wifi leg
//   net ▕██▏     13ms · isp leg
// + history sparkline when slow polls accumulate.
//
// Polls every 10s: one ping to the default gateway, one to 1.1.1.1.
// Widget (not footer): setStatus hook line truncates off in narrow Tern panes.


import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "child_process";
import { promisify } from "util";

type Theme = ExtensionContext["ui"]["theme"];


const execFileAsync = promisify(execFile);

const STATUS_KEY = "aaa-net";
const NET_HOST = "1.1.1.1";
const POLL_MS = 10_000;
const GW_OK_MS = 20;
const GW_SLOW_MS = 50;
const NET_OK_MS = 50;
const NET_SLOW_MS = 150;
const HIST_LEN = 12;
const GAUGE_WIDTH = 9;
const BLOCKS = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

const gwHist: number[] = [];
const netHist: number[] = [];

function latencyColor(theme: Theme, ms: number | undefined, ok: number, slow: number, text: string): string {
	if (ms === undefined) return theme.fg("error", text);
	if (ms <= ok) return theme.fg("success", text);
	if (ms <= slow) return theme.fg("warning", text);
	return theme.fg("error", text);
}

function renderGauge(theme: Theme, ms: number | undefined, worst: number): string {
	if (ms === undefined) return theme.fg("dim", "▕" + "·".repeat(GAUGE_WIDTH) + "▏");
	const fraction = Math.min(1, Math.max(0, ms / worst));
	const fill = Math.round((1 - fraction) * GAUGE_WIDTH);
	const bar = "█".repeat(fill);
	const track = "·".repeat(GAUGE_WIDTH - fill);
	return theme.fg("dim", "▕") + latencyColor(theme, ms, worst / 4, worst / 2, bar) + theme.fg("dim", track + "▏");
}

function renderSparkline(theme: Theme, hist: number[], ok: number, slow: number): string {
	if (hist.length === 0) return theme.fg("dim", "·".repeat(HIST_LEN));
	const values = hist.slice(-HIST_LEN);
	const min = Math.min(...values);
	const max = Math.max(...values);
	const range = max - min;
	let out = theme.fg("dim", "·".repeat(HIST_LEN - values.length));
	for (const v of values) {
		const level = range < 1e-6 ? 4 : Math.min(7, Math.max(0, Math.round(((v - min) / range) * 7)));
		out += latencyColor(theme, v, ok, slow, BLOCKS[level]);
	}
	return out;
}

function formatMs(ms: number | undefined): string {
	if (ms === undefined) return "off";
	return `${ms}ms`;
}


let pollTimer: NodeJS.Timeout | undefined;

function parseMs(stdout: string): number | undefined {
	const m = stdout.match(/time=(\d+\.?\d*)\s*ms/);
	if (!m) return undefined;
	return Math.round(Number(m[1]));
}

async function run(cmd: string, args: string[], timeoutMs: number): Promise<string | undefined> {
	try {
		const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs });
		return stdout;
	} catch {
		return undefined;
	}
}

async function gateway(): Promise<string | undefined> {
	// Absolute paths: extension host env (Tern PTY) may lack /sbin on PATH.
	const mac = await run("/bin/sh", ["-c", "/sbin/route -n get default 2>/dev/null | /usr/bin/awk '/gateway:/{print $2}'"], 3000);
	const gwMac = mac?.trim();
	if (gwMac) return gwMac;
	const lin = await run("/bin/sh", ["-c", "/sbin/ip route show default 2>/dev/null | /usr/bin/awk '{print $3}' | /usr/bin/head -1"], 3000);
	const gwLin = lin?.trim();
	return gwLin ? gwLin : undefined;
}

function render(ctx: ExtensionContext, gwMs: number | undefined, netMs: number | undefined): void {
	const theme = ctx.ui.theme;
	const sep = theme.fg("dim", "·");
	const gwGauge = renderGauge(theme, gwMs, GW_SLOW_MS * 2);
	const netGauge = renderGauge(theme, netMs, NET_SLOW_MS * 2);
	const gwText = latencyColor(theme, gwMs, GW_OK_MS, GW_SLOW_MS, formatMs(gwMs).padStart(6));
	const netText = latencyColor(theme, netMs, NET_OK_MS, NET_SLOW_MS, formatMs(netMs).padStart(6));
	const gwSpark = renderSparkline(theme, gwHist, GW_OK_MS, GW_SLOW_MS);
	const netSpark = renderSparkline(theme, netHist, NET_OK_MS, NET_SLOW_MS);
	const lines = [
		`${theme.fg("accent", "net")} ${sep} ${theme.fg("dim", "gw")} ${gwGauge} ${gwText} ${gwSpark}`,
		`${theme.fg("dim", "   ")} ${sep} ${theme.fg("dim", "net")} ${netGauge} ${netText} ${netSpark}`,
	];
	ctx.ui.setWidget(STATUS_KEY, lines, { placement: "aboveEditor" });
}

async function poll(ctx: ExtensionContext): Promise<void> {
	const gw = await gateway();
	if (!gw) {
		render(ctx, undefined, undefined);
		return;
	}
	const gwOut = await run("/sbin/ping", ["-c", "1", "-t", "2", gw], 4000);
	const gwMs = gwOut !== undefined ? parseMs(gwOut) : undefined;
	if (gwMs !== undefined) { gwHist.push(gwMs); if (gwHist.length > HIST_LEN) gwHist.shift(); }
	const netOut = await run("/sbin/ping", ["-c", "1", "-t", "2", NET_HOST], 4000);
	const netMs = netOut !== undefined ? parseMs(netOut) : undefined;
	if (netMs !== undefined) { netHist.push(netMs); if (netHist.length > HIST_LEN) netHist.shift(); }
	render(ctx, gwMs, netMs);
}

function armSession(ctx: ExtensionContext): void {
	clearInterval(pollTimer);
	void poll(ctx);
	pollTimer = setInterval(() => void poll(ctx), POLL_MS);
}

export default function netLatency(pi: ExtensionAPI) {
	pi.on("session_start", (_event, ctx) => armSession(ctx));
	pi.on("session_switch", (_event, ctx) => armSession(ctx));
	pi.on("session_shutdown", () => {
		clearInterval(pollTimer);
	});

	pi.registerCommand("net-latency", {
		description: "Show current gateway + internet RTT",
		handler: async (_args, ctx) => {
			await poll(ctx);
			ctx.ui.notify("[net-latency] refreshed", "info");
		},
	});
}
