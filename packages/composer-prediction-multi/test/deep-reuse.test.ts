import { describe, expect, test } from "bun:test";
import { countUserTurns, hasWarmContext, isTurnZero, type SessionEntryLike, wrapWithDeep } from "../src/helpers";
import composerPredictionMulti, { DEEP_KEY } from "../src/index";

function userEntry(text: string): SessionEntryLike {
	return { type: "message", message: { role: "user", content: text } };
}

describe("deep & reuse helpers", () => {
	test("wrapWithDeep prefixes text once and handles empty drafts", () => {
		expect(wrapWithDeep("")).toBe("/deep ");
		expect(wrapWithDeep("   ")).toBe("/deep ");
		expect(wrapWithDeep("audit cache eviction")).toBe("/deep audit cache eviction");
		expect(wrapWithDeep("/deep audit cache eviction")).toBe("/deep audit cache eviction");
		expect(wrapWithDeep("/DEEP already deep")).toBe("/DEEP already deep");
	});

	test("isTurnZero and hasWarmContext track user turn counts", () => {
		const empty: SessionEntryLike[] = [];
		const one = [userEntry("hi")];
		const three = [userEntry("a"), { type: "message", message: { role: "assistant", content: "ok" } }, userEntry("b"), userEntry("c")];

		expect(countUserTurns(empty)).toBe(0);
		expect(isTurnZero(empty)).toBe(true);
		expect(hasWarmContext(empty)).toBe(false);

		expect(isTurnZero(one)).toBe(false);
		expect(hasWarmContext(one)).toBe(false);

		expect(countUserTurns(three)).toBe(3);
		expect(hasWarmContext(three)).toBe(true);
	});

	test("Alt+D prefixes composer text and turn-0 status pill clears on agent_start", () => {
		const handlers: Record<string, Array<(ev: unknown, ctx: unknown) => void>> = {};
		let keyHandler: ((key: { id: string; kind?: string }) => boolean) | undefined;
		let editorText = "refactor parser";
		const statuses: Array<[string, string | undefined]> = [];

		const pi = {
			setLabel() { },
			on(ev: string, fn: (ev: unknown, ctx: unknown) => void) {
				(handlers[ev] ??= []).push(fn);
			},
			registerCommand() { },
			appendEntry() { },
		};

		const ctx = {
			hasUI: true,
			isIdle: () => true,
			sessionManager: { getEntries: () => [] },
			modelRegistry: { getAvailable: () => [] },
			ui: {
				getEditorText: () => editorText,
				setEditorText: (next: string) => {
					editorText = next;
				},
				setStatus: (key: string, text: string | undefined) => {
					statuses.push([key, text]);
				},
				setWidget() { },
				notify() { },
				composer: {
					addKeyHandler(fn: (key: { id: string; kind?: string }) => boolean) {
						keyHandler = fn;
						return () => { };
					},
				},
			},
		};

		composerPredictionMulti(pi as never);
		for (const fn of handlers.session_start ?? []) fn({}, ctx);

		expect(statuses).toContainEqual(["composer-deep-hint", "Alt+D /deep"]);
		expect(keyHandler?.({ id: DEEP_KEY })).toBe(true);
		expect(editorText).toBe("/deep refactor parser");

		// Pressing Alt+D again is idempotent.
		expect(keyHandler?.({ id: DEEP_KEY })).toBe(true);
		expect(editorText).toBe("/deep refactor parser");

		// Once agent_start fires, turn-0 hint clears.
		for (const fn of handlers.agent_start ?? []) fn({}, ctx);
		expect(statuses.at(-1)).toEqual(["composer-deep-hint", undefined]);
	});
});
