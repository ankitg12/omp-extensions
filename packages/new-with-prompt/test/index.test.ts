import { beforeEach, describe, expect, test, vi } from "bun:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@oh-my-pi/pi-coding-agent";
import newWithPrompt, { COMMAND_NAME } from "../src/index";

type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;

describe("new-with-prompt extension", () => {
	let registeredName = "";
	let handler: CommandHandler | undefined;
	let sendUserMessage = vi.fn(async (_content: string) => undefined);
	let newSession = vi.fn(async () => ({ cancelled: false }));
	let setEditorText = vi.fn((_text: string) => undefined);
	let events: string[] = [];

	function makeCtx(): ExtensionCommandContext {
		return {
			newSession,
			ui: { setEditorText },
		} as unknown as ExtensionCommandContext;
	}

	beforeEach(() => {
		registeredName = "";
		handler = undefined;
		events = [];
		newSession = vi.fn(async () => {
			events.push("newSession");
			return { cancelled: false };
		});
		sendUserMessage = vi.fn(async (content: string) => {
			events.push(`sendUserMessage:${content}`);
		});
		setEditorText = vi.fn((_text: string) => undefined);

		const api = {
			setLabel: vi.fn(),
			sendUserMessage,
			registerCommand: (name: string, options: { handler: CommandHandler }) => {
				registeredName = name;
				handler = options.handler;
			},
		} as unknown as ExtensionAPI;

		newWithPrompt(api);
	});

	test("registers non-reserved /newp command", () => {
		expect(registeredName).toBe(COMMAND_NAME);
		expect(registeredName).toBe("newp");
		expect(handler).toBeDefined();
	});

	test("starts a new session then sends the trimmed prompt", async () => {
		await handler?.("  investigate cache miss  ", makeCtx());
		expect(events).toEqual(["newSession", "sendUserMessage:investigate cache miss"]);
		expect(setEditorText).not.toHaveBeenCalled();
	});

	test("starts a new session without sending when args are blank", async () => {
		await handler?.("   ", makeCtx());
		expect(events).toEqual(["newSession"]);
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(setEditorText).not.toHaveBeenCalled();
	});

	test("restores prompt to editor and does not send when newSession is cancelled", async () => {
		newSession = vi.fn(async () => ({ cancelled: true }));
		await handler?.("  keep this idea  ", makeCtx());
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(setEditorText).toHaveBeenCalledWith("keep this idea");
	});

	test("does not touch editor when cancelled with empty args", async () => {
		newSession = vi.fn(async () => ({ cancelled: true }));
		await handler?.("", makeCtx());
		expect(sendUserMessage).not.toHaveBeenCalled();
		expect(setEditorText).not.toHaveBeenCalled();
	});
});
