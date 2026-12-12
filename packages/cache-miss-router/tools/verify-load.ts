#!/usr/bin/env bun
/** Verify the installed OMP loader and status UI without sending an LLM request. */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const extension = fileURLToPath(new URL("../src/diagnostics.ts", import.meta.url));
const cwd = tmpdir(); // No unique directory or cleanup; Windows may retain cwd handles after exit.
const args = ["--mode", "rpc", "--no-session", "--no-extensions", "--no-tools", "--no-lsp", "--no-skills", "--no-rules", "--no-title", "--extension", extension];
const child = spawn(process.env.OMP_BIN ?? "omp", args, {
	cwd,
	stdio: ["pipe", "pipe", "pipe"],
	windowsHide: true,
});
let ready = false;
let found = false;
let notified = false;
let localOnly = false;
let failed = false;
let stderrBytes = 0;
let sent = false;
const observedFrames: { type: unknown; keys: string[] }[] = [];
function fail(message: string) {
	if (failed) return;
	failed = true;
	console.error(message);
	console.error(JSON.stringify({ observedFrames }));
	child.stdin.end();
	child.kill();
}
const timeout = setTimeout(() => fail("FAIL: OMP loader/status verification exceeded 25 seconds"), 25_000);
function send(value: unknown) {
	child.stdin.write(`${JSON.stringify(value)}\n`);
}
function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
const lines = createInterface({ input: child.stdout });
child.stderr.on("data", (data: Buffer) => { stderrBytes += data.length; });
child.on("error", () => fail("FAIL: could not start installed OMP"));
lines.on("line", line => {
	let parsed: unknown;
	try { parsed = JSON.parse(line); } catch { return; }
	const event = record(parsed);
	if (!event) return;
	const data = record(event.data);
	if (observedFrames.length < 30) observedFrames.push({ type: event.type, keys: Object.keys(event) });
	if (event.type === "response" && event.success === false) return fail(`FAIL: RPC rejected check: ${String(event.error)}`);
	if (event.type === "agent_start") return fail("FAIL: unexpected model invocation");
	if (event.type === "extension_error") return fail("FAIL: extension runtime error");
	if (event.type === "ready") {
		ready = true;
		send({ id: "cache-load-commands", type: "get_available_commands" });
	}
	if (event.type === "response" && event.id === "cache-load-commands") {
		found = event.success === true && Array.isArray(data?.commands) && data.commands.some(c => record(c)?.name === "cache-diagnostics");
		if (!found) return fail("FAIL: cache-diagnostics command not registered");
		if (!sent) {
			sent = true;
			send({ id: "cache-load-status", type: "prompt", message: "/cache-diagnostics" });
		}
	}
	if (event.type === "extension_ui_request" && event.method === "notify" && typeof event.message === "string" && /[Cc]ache [Dd]iagnostics/.test(event.message)) {
		notified = true;
		console.log(event.message);
	}
	if (event.type === "response" && event.id === "cache-load-status") {
		if (!event.success) return fail("FAIL: status command rejected");
		localOnly = data?.agentInvoked === false;
	}
	if (event.type === "prompt_result" && event.id === "cache-load-status") localOnly = event.agentInvoked === false;
	if (found && notified && localOnly) child.stdin.end();
});
await new Promise<void>(done => child.on("close", code => {
	clearTimeout(timeout);
	lines.close();
	const passed = !failed && code === 0 && ready && found && notified && localOnly;
	console.log(JSON.stringify({ check: "installed-omp-cache-diagnostics", ready, commandRegistered: found, statusNotified: notified, noModelInvocation: localOnly, exitCode: code, stderrBytes, passed }));
	process.exitCode = passed ? 0 : 1;
	done();
}));
