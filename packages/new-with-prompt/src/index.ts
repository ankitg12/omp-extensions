import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";

export const COMMAND_NAME = "newp";

export async function runNewWithPrompt(
	pi: Pick<ExtensionAPI, "sendUserMessage">,
	args: string,
	ctx: Pick<ExtensionCommandContext, "newSession" | "ui">,
): Promise<{ started: boolean; sent: boolean }> {
	const prompt = args.trim();
	const result = await ctx.newSession();
	if (result.cancelled) {
		if (prompt) {
			ctx.ui.setEditorText?.(prompt);
		}
		return { started: false, sent: false };
	}
	if (!prompt) {
		return { started: true, sent: false };
	}
	// Fire-and-forget: sendUserMessage runs the new turn and tracks errors in runtime-init.
	void pi.sendUserMessage(prompt);
	return { started: true, sent: true };
}

export default function newWithPrompt(pi: ExtensionAPI): void {
	pi.setLabel("new-with-prompt");
	pi.registerCommand(COMMAND_NAME, {
		description: "Start a new session and send an initial prompt",
		handler: async (args, ctx) => {
			await runNewWithPrompt(pi, args, ctx);
		},
	});
}
