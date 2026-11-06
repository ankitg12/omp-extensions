// net-latency-omp — gateway + internet RTT in the OMP footer.
//
// Polls every 10s: one ping to the default gateway (local WiFi leg),
// one ping to 1.1.1.1 (ISP leg). Renders via ctx.ui.setStatus:
//   "gw 4ms / net 13ms"  healthy
//   "gw off / net 13ms"   local link down
//   "gw 4ms / net off"    ISP down
//   "net off"             no route at all
//
// Zero extra screen rows: joins the shared footer line OMP already shows.
// Same setStatus pattern as agent-afk-omp (STATUS_KEY + "" to clear).

import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const STATUS_KEY = "aaa-net";
const NET_HOST = "1.1.1.1";
const POLL_MS = 10_000;

let pollTimer: NodeJS.Timeout | undefined;

function parseMs(stdout: string): string | undefined {
	const m = stdout.match(/time=(\d+\.?\d*)\s*ms/);
	if (!m) return undefined;
	return String(Math.round(Number(m[1])));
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

function render(ctx: ExtensionContext, gwMs: string | undefined, netMs: string | undefined): void {
	let text: string;
	if (gwMs === undefined && netMs === undefined) text = "net off — no route";
	else if (gwMs === undefined) text = `net ${netMs}ms · gw unreachable (wifi?)`;
	else if (netMs === undefined) text = `gw ${gwMs}ms · net unreachable (isp?)`;
	else text = `gw ${gwMs}ms · net ${netMs}ms`;
	// Widget, not footer: renders above the editor at message width.
	// setStatus hook line truncates off in narrow Tern panes (also hides AFK).
	ctx.ui.setWidget(STATUS_KEY, [text], { placement: "aboveEditor" });
}

async function poll(ctx: ExtensionContext): Promise<void> {
	const gw = await gateway();
	if (!gw) {
		render(ctx, undefined, undefined);
		return;
	}
	const gwOut = await run("/sbin/ping", ["-c", "1", "-t", "2", gw], 4000);
	const gwMs = gwOut !== undefined ? parseMs(gwOut) : undefined;
	const netOut = await run("/sbin/ping", ["-c", "1", "-t", "2", NET_HOST], 4000);
	const netMs = netOut !== undefined ? parseMs(netOut) : undefined;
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
