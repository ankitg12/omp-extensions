import { spawnSync } from "node:child_process";

export interface ClipboardResult {
	ok: boolean;
	method?: string;
	error?: string;
}

interface ClipboardCommand {
	name: string;
	cmd: string;
	args: string[];
}

function candidateCommands(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ClipboardCommand[] {
	if (platform === "darwin") {
		return [{ name: "pbcopy", cmd: "pbcopy", args: [] }];
	}
	if (platform === "win32") {
		return [{ name: "clip.exe", cmd: "clip.exe", args: [] }];
	}
	const list: ClipboardCommand[] = [];
	if (env.WAYLAND_DISPLAY) {
		list.push({ name: "wl-copy", cmd: "wl-copy", args: [] });
	}
	if (env.DISPLAY) {
		list.push(
			{ name: "xclip", cmd: "xclip", args: ["-selection", "clipboard"] },
			{ name: "xsel", cmd: "xsel", args: ["--clipboard", "--input"] },
		);
	}
	if (list.length === 0) {
		list.push(
			{ name: "wl-copy", cmd: "wl-copy", args: [] },
			{ name: "xclip", cmd: "xclip", args: ["-selection", "clipboard"] },
			{ name: "xsel", cmd: "xsel", args: ["--clipboard", "--input"] },
		);
	}
	return list;
}

/** Copy UTF-8 text to the system clipboard using native OS/display utilities. */
export function copyToClipboard(text: string): ClipboardResult {
	if (!text) return { ok: false, error: "Nothing to copy" };
	let lastError = "No clipboard utility found (install wl-copy or xclip)";
	for (const candidate of candidateCommands()) {
		try {
			// Use "ignore" for stdout/stderr: wl-copy and xclip fork background daemons
			// that inherit open pipe FDs and would otherwise stall spawnSync until timeout.
			const res = spawnSync(candidate.cmd, candidate.args, {
				input: text,
				encoding: "utf8",
				stdio: ["pipe", "ignore", "ignore"],
				timeout: 3000,
			});
			if (!res.error && res.status === 0) {
				return { ok: true, method: candidate.name };
			}
			if (res.error) {
				const err = res.error as NodeJS.ErrnoException;
				if (err.code !== "ENOENT") lastError = `${candidate.name}: ${err.message}`;
			} else if (res.status !== 0) {
				lastError = `${candidate.name}: exited with status ${res.status ?? "unknown"}`;
			}
		} catch (err) {
			lastError = `${candidate.name}: ${err instanceof Error ? err.message : String(err)}`;
		}
	}
	return { ok: false, error: lastError };
}
