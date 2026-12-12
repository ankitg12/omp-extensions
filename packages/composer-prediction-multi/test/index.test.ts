import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	applyTextEdit,
	commitPickerEdit,
	createPickerState,
	CUSTOM_ENTRY_TYPE,
	extractLatestPredictions,
	formatCombinedPrompts,
	getSelectedPickerItems,
	isItemEdited,
	mergeIntoComposer,
	movePickerItem,
	parsePredictionChoices,
	renderSuggestionsWidget,
	resolvePickedPredictions,
	type SessionEntryLike,
	selectAllOptionLabel,
	toggleAllPickerItems,
	togglePickerIndex,
	WIDGET_KEY,
} from "../src/helpers";
import composerPredictionMulti, { ALL_KEY, PICK_KEY } from "../src/index";
import {
	buildConversationTail,
	buildPredictionRequest,
	defaultConfigPath,
	defaultLogPath,
	type EphemeralTurnRunner,
	extractReplyTextFromResponse,
	fetchNativePredictions,
	isNativeModelSpec,
	loadConfig,
	NATIVE_PREDICTION_PROMPT,
	resolvePredictionModel,
	saveConfig,
} from "../src/predictor";

describe("prediction parsing, select-all, and session extraction", () => {
	test("parsePredictionChoices strips list markers, quotes, preamble, and deduplicates", () => {
		const reply = [
			"Here are some options:",
			'1. "add this 15s timeout finding to issue 16287"',
			"- commit and push composer-prediction-multi",
			"2. Commit and push composer-prediction-multi!",
			"3. build a separate fast-model prediction extension",
		].join("\n");
		expect(parsePredictionChoices(reply)).toEqual([
			"add this 15s timeout finding to issue 16287",
			"commit and push composer-prediction-multi",
			"build a separate fast-model prediction extension",
		]);
	});

	test("parsePredictionChoices returns empty on NO_PREDICTION", () => {
		expect(parsePredictionChoices("NO_PREDICTION")).toEqual([]);
	});

	test("extractLatestPredictions reads both built-in model_usage and custom entries, ignoring stale turns", () => {
		const builtIn: SessionEntryLike[] = [
			{ type: "message", message: { role: "user" } },
			{ type: "message", message: { role: "assistant" } },
			{
				type: "model_usage",
				purpose: "composer-prediction",
				stopReason: "stop",
				completion: { reply: "task one\ntask two" },
			},
		];
		expect(extractLatestPredictions(builtIn)).toEqual({ choices: ["task one", "task two"] });

		const withCustom: SessionEntryLike[] = [
			...builtIn,
			{
				type: "custom",
				customType: CUSTOM_ENTRY_TYPE,
				data: { choices: ["fast one", "fast two"], model: "fast-mini" },
			},
		];
		expect(extractLatestPredictions(withCustom)).toEqual({
			choices: ["fast one", "fast two"],
			sourceModel: "fast-mini",
		});

		const stale: SessionEntryLike[] = [
			...withCustom,
			{ type: "message", message: { role: "user" } },
		];
		expect(extractLatestPredictions(stale)).toEqual({ choices: [] });
	});

	test("resolvePickedPredictions expands Select all sentinel and deduplicates custom input", () => {
		const choices = ["task one", "task two", "task three"];
		expect(resolvePickedPredictions(choices, [selectAllOptionLabel(3)])).toEqual(choices);
		expect(resolvePickedPredictions(choices, [selectAllOptionLabel(3), "task one"], "extra note")).toEqual([
			"task one",
			"task two",
			"task three",
			"extra note",
		]);
		expect(resolvePickedPredictions(choices, ["task two"])).toEqual(["task two"]);
	});

	test("mergeIntoComposer and renderSuggestionsWidget format cleanly", () => {
		const choices = ["task one", "task two"];
		expect(mergeIntoComposer("", choices, choices)).toBe("1. task one\n2. task two");
		expect(mergeIntoComposer("task one", choices, choices)).toBe("1. task one\n2. task two");
		expect(mergeIntoComposer("also:", choices, choices)).toBe("also:\n\n1. task one\n2. task two");
		expect(formatCombinedPrompts(["only one"])).toBe("only one");

		const lines = renderSuggestionsWidget(choices, "fast-mini");
		expect(lines?.[0]).toContain("Suggestions (2) via fast-mini");
		expect(lines?.[1]).toBe("  1. task one");
	});
});

describe("fast-model predictor helpers", () => {
	test("buildConversationTail extracts compact user/assistant text turns", () => {
		const entries: SessionEntryLike[] = [
			{ type: "message", message: { role: "user", content: "first question" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "first answer" }],
				},
			},
		];
		expect(buildConversationTail(entries)).toBe("User: first question\n\nAssistant: first answer");
	});

	test("resolvePredictionModel matches provider/id, id, and substring", () => {
		const models = [
			{ id: "fast-mini", provider: "openai", api: "openai-responses", baseUrl: "https://example.test/v1" },
			{ id: "claude-haiku", provider: "anthropic", api: "anthropic-messages", baseUrl: "https://example.test/anthropic" },
		];
		expect(resolvePredictionModel(models, "openai/fast-mini")?.id).toBe("fast-mini");
		expect(resolvePredictionModel(models, "fast-mini")?.id).toBe("fast-mini");
		expect(resolvePredictionModel(models, "mini")?.id).toBe("fast-mini");
	});

	test("buildPredictionRequest and extractReplyTextFromResponse support all 3 APIs", () => {
		const respReq = buildPredictionRequest(
			{ id: "fast-mini", provider: "openai", api: "openai-responses", baseUrl: "https://gw.test/v1" },
			"User: hi",
			{ "Ocp-Apim-Subscription-Key": "secret" },
		);
		expect(respReq?.url).toBe("https://gw.test/v1/responses");
		expect(respReq?.headers["Ocp-Apim-Subscription-Key"]).toBe("secret");
		expect(respReq?.headers.Authorization).toBeUndefined();
		expect(
			extractReplyTextFromResponse("openai-responses", {
				output: [{ content: [{ type: "output_text", text: "opt1\nopt2" }] }],
			}),
		).toBe("opt1\nopt2");

		const chatReq = buildPredictionRequest(
			{ id: "fast-chat", provider: "p", api: "openai-completions", baseUrl: "https://gw.test/v1/" },
			"User: hi",
			{},
			"sk-123",
		);
		expect(chatReq?.url).toBe("https://gw.test/v1/chat/completions");
		expect(chatReq?.headers.Authorization).toBe("Bearer sk-123");
		expect(
			extractReplyTextFromResponse("openai-completions", {
				choices: [{ message: { content: "a\nb" } }],
			}),
		).toBe("a\nb");

		const claudeReq = buildPredictionRequest(
			{ id: "haiku", provider: "a", api: "anthropic-messages", baseUrl: "https://gw.test/Anthropic" },
			"User: hi",
			{},
			"ant-key",
		);
		expect(claudeReq?.url).toBe("https://gw.test/Anthropic/v1/messages");
		expect(claudeReq?.headers["x-api-key"]).toBe("ant-key");
		expect(
			extractReplyTextFromResponse("anthropic-messages", {
				content: [{ type: "text", text: "x\ny" }],
			}),
		).toBe("x\ny");
	});

	test("defaultConfigPath and defaultLogPath follow XDG Base Directory Specification", () => {
		expect(defaultConfigPath({ XDG_CONFIG_HOME: "/tmp/custom-xdg" })).toBe(
			"/tmp/custom-xdg/omp/composer-prediction-multi.json",
		);
		expect(defaultConfigPath({})).toBe(
			path.join(os.homedir(), ".config", "omp", "composer-prediction-multi.json"),
		);
		expect(defaultLogPath({ XDG_STATE_HOME: "/tmp/custom-state" })).toBe(
			"/tmp/custom-state/omp/composer-prediction-multi.log",
		);
		expect(defaultLogPath({})).toBe(
			path.join(os.homedir(), ".local", "state", "omp", "composer-prediction-multi.log"),
		);
	});

		test("buildPredictionRequest defaults reasoning effort to none and respects config overrides", () => {
		const reasoningReq = buildPredictionRequest(
			{ id: "fast-reason", provider: "p", api: "openai-responses", baseUrl: "https://ex.test/v1", reasoning: true },
			"User: hi",
			{ "api-key": "k" },
		);
		expect(reasoningReq?.body.max_output_tokens).toBe(512);
		expect(reasoningReq?.body.reasoning).toEqual({ effort: "none" });

		const customReq = buildPredictionRequest(
			{ id: "fast-reason", provider: "p", api: "openai-responses", baseUrl: "https://ex.test/v1", reasoning: true },
			"User: hi",
			{ "api-key": "k" },
			undefined,
			{ reasoningEffort: "low", maxOutputTokens: 256 },
		);
		expect(customReq?.body.max_output_tokens).toBe(256);
		expect(customReq?.body.reasoning).toEqual({ effort: "low" });

		const plainReq = buildPredictionRequest(
			{ id: "fast-plain", provider: "p", api: "openai-responses", baseUrl: "https://ex.test/v1" },
			"User: hi",
			{ "api-key": "k" },
		);
		expect(plainReq?.body.reasoning).toBeUndefined();
	});

	test("loadConfig and saveConfig round-trip model, reasoningEffort, and maxOutputTokens", () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cpm-test-"));
		const cfgPath = path.join(tmpDir, "cfg.json");
		expect(loadConfig(cfgPath)).toEqual({});
		saveConfig(
			{
				model: "openai/fast-mini",
				reasoningEffort: "none",
				maxOutputTokens: 512,
				maxTailMessages: 4,
				maxTailChars: 4000,
				maxMsgChars: 800,
				maxCompactionSummaryChars: 1500,
				requestTimeoutMs: 8000,
				maxRetries: 2,
			},
			cfgPath,
		);
		expect(loadConfig(cfgPath)).toEqual({
			model: "openai/fast-mini",
			reasoningEffort: "none",
			maxOutputTokens: 512,
			maxTailMessages: 4,
			maxTailChars: 4000,
			maxMsgChars: 800,
			maxCompactionSummaryChars: 1500,
			requestTimeoutMs: 8000,
			maxRetries: 2,
		});
		saveConfig({ model: undefined }, cfgPath);
		expect(loadConfig(cfgPath)).toEqual({
			reasoningEffort: "none",
			maxOutputTokens: 512,
			maxTailMessages: 4,
			maxTailChars: 4000,
			maxMsgChars: 800,
			maxCompactionSummaryChars: 1500,
			requestTimeoutMs: 8000,
			maxRetries: 2,
		});
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	test("buildConversationTail includes latest compaction summary and post-compaction turns", () => {
		const tail = buildConversationTail([
			{ type: "message", message: { role: "user", content: "old pre-compaction turn" } },
			{ type: "compaction", id: "cmp-1", summary: "Goal: ship feature X. Next: run tests." },
			{ type: "message", message: { role: "assistant", content: "Tests are green." } },
		]);
		expect(tail).toContain("Compacted session summary:\nGoal: ship feature X. Next: run tests.");
		expect(tail).toContain("Assistant: Tests are green.");
		expect(tail).not.toContain("old pre-compaction turn");
	});
});

describe("composerPredictionMulti askDialog & session resume flow", () => {
		test("includes Select all option, intercepts 2nd Tab, restores on resume, and handles Alt+E", async () => {
		const prevEnv = process.env.OMP_PREDICTION_MODEL;
		process.env.OMP_PREDICTION_MODEL = "off";
		try {
		const events = new Map<string, (ev: unknown, ctx: unknown) => void>();
		let keyHandler: ((key: { id: string; kind?: string }) => boolean) | undefined;
		let terminalHandler: ((data: string) => { consume?: boolean } | undefined) | undefined;
		let editorText = "";
		let widgetLines: readonly string[] | undefined;
		let statusText: string | undefined;
		let askCalls = 0;

		let entries: SessionEntryLike[] = [
			{ type: "message", message: { role: "assistant" } },
			{
				type: "model_usage",
				purpose: "composer-prediction",
				stopReason: "stop",
				completion: { reply: "task one\ntask two\ntask three" },
			},
		];

		const pi = {
			setLabel: () => {},
			on: (name: string, fn: (event: unknown, ctx: unknown) => void) => {
				events.set(name, fn);
			},
			registerCommand: () => {},
			appendEntry: () => {},
		};
		const ctx = {
			hasUI: true,
			sessionManager: { getEntries: () => entries },
			modelRegistry: { getAvailable: () => [], getApiKey: async () => undefined },
			ui: {
				getEditorText: () => editorText,
				setEditorText: (t: string) => {
					editorText = t;
				},
				notify: () => {},
				setWidget: (key: string, content: readonly string[] | undefined) => {
					if (key === WIDGET_KEY) widgetLines = content;
				},
				setStatus: (_key: string, text: string | undefined) => {
					statusText = text;
				},
				askDialog: async (questions: Array<{ multi?: boolean; options: Array<{ label: string }> }>) => {
					askCalls++;
					expect(questions[0]?.multi).toBe(true);
					expect(questions[0]?.options[0]?.label).toBe("Select all (3)");
					return {
						kind: "submit" as const,
						results: [
							{
								id: "predictions",
								question: "",
								options: ["Select all (3)", "task one", "task two", "task three"],
								multi: true,
								selectedOptions: askCalls === 1 ? ["Select all (3)"] : ["task one", "task three"],
							},
						],
					};
				},
								onTerminalInput: (fn: (data: string) => { consume?: boolean } | undefined) => {
					terminalHandler = fn;
					return () => {
						terminalHandler = undefined;
					};
				},
				composer: {
					addKeyHandler: (fn: (key: { id: string; kind: string }) => boolean) => {
						keyHandler = fn;
						return () => {
							keyHandler = undefined;
						};
					},
				},
			},
		};

		composerPredictionMulti(pi as never);

		// Resume shows saved suggestions widget; single Tab opens checkboxes and Select all expands all 3
		events.get("session_start")?.({}, ctx);
		expect(widgetLines?.length).toBe(4);
		expect(keyHandler?.({ id: "tab", kind: "press" })).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(askCalls).toBe(1);
		expect(widgetLines).toBeUndefined();
		expect(editorText).toBe("1. task one\n2. task two\n3. task three");

		// Empty composer Tab ALWAYS intercepts (never falls through to file menu), even when widget is hidden
		editorText = "";
		expect(keyHandler?.({ id: "tab", kind: "press" })).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(askCalls).toBe(2);
		expect(editorText).toBe("1. task one\n2. task three");

		// Non-empty non-matching user text lets OMP's normal Tab autocomplete (@file / /cmd) pass through
		editorText = "@src/";
		expect(keyHandler?.({ id: "tab", kind: "press" })).toBe(false);

		// Matching draft still opens picker on Tab
		editorText = "task one";
		expect(keyHandler?.({ id: "tab", kind: "press" })).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(askCalls).toBe(3);
		expect(editorText).toBe("1. task one\n2. task three");

		// Alt+S and Alt+E work directly
		expect(keyHandler?.({ id: PICK_KEY, kind: "press" })).toBe(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(askCalls).toBe(4);

		editorText = "";
		expect(keyHandler?.({ id: ALL_KEY, kind: "press" })).toBe(true);
		expect(editorText).toBe("1. task one\n2. task two\n3. task three");

		// Switching to an empty session clears widget
		entries = [];
		events.get("session_switch")?.({ reason: "new" }, ctx);
		expect(widgetLines).toBeUndefined();

		// Compaction restores saved suggestions widget and Esc dismisses even with composer text
		entries = [
			{ type: "message", id: "m-1", message: { role: "assistant", content: "Done." } },
			{
				type: "custom",
				customType: CUSTOM_ENTRY_TYPE,
				data: { choices: ["verify deploy", "write changelog"], model: "fast-mini" },
			},
			{ type: "compaction", id: "cmp-2", summary: "Completed deploy prep." },
		];
		events.get("session_compact")?.({}, ctx);
		expect(widgetLines?.[0]).toContain("Suggestions (2) via fast-mini");

		editorText = "draft in progress";
		expect(keyHandler?.({ id: "escape", kind: "press" })).toBe(true);
		expect(widgetLines).toBeUndefined();

		// auto_compaction_end (non-aborted) also restores widget
		events.get("auto_compaction_end")?.({ aborted: false, willRetry: false }, ctx);
		expect(widgetLines?.[0]).toContain("Suggestions (2) via fast-mini");

		// Aborted auto_compaction_end does not re-show dismissed widget
		expect(keyHandler?.({ id: "escape", kind: "press" })).toBe(true);
		events.get("auto_compaction_end")?.({ aborted: true, willRetry: false }, ctx);
		expect(widgetLines).toBeUndefined();

		// Single raw/Kitty Esc via onTerminalInput aborts open askDialog and dismisses widget
		let capturedSignal: AbortSignal | undefined;
		const dialogGate = Promise.withResolvers<unknown>();
		ctx.ui.askDialog = async (_qs: unknown, opts?: { signal?: AbortSignal }) => {
			capturedSignal = opts?.signal;
			return await dialogGate.promise;
		};
		events.get("session_compact")?.({}, ctx);
		editorText = "";
		expect(keyHandler?.({ id: "tab", kind: "press" })).toBe(true);
		expect(capturedSignal?.aborted).toBe(false);
		expect(terminalHandler?.("\x1b[27u")).toEqual({ consume: true });
		expect(capturedSignal?.aborted).toBe(true);
		dialogGate.resolve(undefined);
		await Promise.resolve();

		events.get("session_compact")?.({}, ctx);
		expect(widgetLines?.[0]).toContain("Suggestions (2) via fast-mini");
		expect(statusText).toBe("💡 2 (Alt+S)");
		expect(terminalHandler?.("\x1b")).toEqual({ consume: true });
		expect(widgetLines).toBeUndefined();
		// Status pill persists after Esc dismissal so the shortcut stays discoverable
		expect(statusText).toBe("💡 2 (Alt+S)");
		expect(terminalHandler?.("\x1b")).toBeUndefined();
		// agent_start clears the status pill while the model is working
		events.get("agent_start")?.({}, ctx);
		expect(statusText).toBeUndefined();
		} finally {
			if (prevEnv === undefined) delete process.env.OMP_PREDICTION_MODEL;
			else process.env.OMP_PREDICTION_MODEL = prevEnv;
		}
	});
});

describe("native ephemeral-turn prediction mode", () => {
	test("isNativeModelSpec matches native case-insensitively", () => {
		expect(isNativeModelSpec("native")).toBe(true);
		expect(isNativeModelSpec(" NATIVE ")).toBe(true);
		expect(isNativeModelSpec("acme-corp/acme-large")).toBe(false);
		expect(isNativeModelSpec(undefined)).toBe(false);
	});

	test("fetchNativePredictions preserves prompt cache options, parses choices, and retries once", async () => {
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cpm-native-"));
		const cfgPath = path.join(tmpDir, "config.json");
		saveConfig({ model: "native", requestTimeoutMs: 5_000, maxRetries: 1 }, cfgPath);

		const calls: Array<Record<string, unknown>> = [];
		let attempt = 0;
		const runner: EphemeralTurnRunner = async options => {
			calls.push(options as unknown as Record<string, unknown>);
			attempt += 1;
			if (attempt === 1) throw new Error("transient gateway 503");
			return {
				replyText: "run the tests\ncommit this change\ncheck cache read logs",
				assistantMessage: {
					model: "gemini-4-neon",
					provider: "mock-provider",
					usage: { input: 180, cacheRead: 42_000, output: 24 },
				},
			};
		};

		const entries: SessionEntryLike[] = [
			{ type: "message", id: "u1", message: { role: "user", content: "implement B" } },
			{ type: "message", id: "a1", message: { role: "assistant", content: "Done." } },
		];
		let retried = 0;
		const res = await fetchNativePredictions(runner, entries, undefined, () => {
			retried += 1;
		}, cfgPath);

		expect(retried).toBe(1);
		expect(calls).toHaveLength(2);
		expect(calls[0]?.promptText).toBe(NATIVE_PREDICTION_PROMPT);
		expect(calls[0]?.minimizeEffort).toBe(true);
		expect(calls[0]?.purpose).toBe("composer-prediction");
		expect("maxTokens" in (calls[0] ?? {})).toBe(false);
		expect("tools" in (calls[0] ?? {})).toBe(false);
		expect(res?.choices).toEqual(["run the tests", "commit this change", "check cache read logs"]);
		expect(res?.modelLabel).toBe("native · gemini-4-neon");
		expect(res?.cacheRead).toBe(42_000);

		// Empty session skips without calling runEphemeralTurn
		const emptyRes = await fetchNativePredictions(runner, [], undefined, undefined, cfgPath);
		expect(emptyRes).toBeUndefined();
		expect(calls).toHaveLength(2);
	});

	test("/pm native, /pm test, agent_end, and /pm off persist and clear config properly", async () => {
		const prevXdg = process.env.XDG_CONFIG_HOME;
		const prevModel = process.env.OMP_PREDICTION_MODEL;
		const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cpm-xdg-"));
		process.env.XDG_CONFIG_HOME = tmpDir;
		delete process.env.OMP_PREDICTION_MODEL;

		try {
			const events = new Map<string, (ev: unknown, ctx: unknown) => void>();
			const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
			const appended: Array<{ type: string; data: unknown }> = [];
			let nextAppendGate: PromiseWithResolvers<void> | undefined;
			const notices: string[] = [];
			let widgetLines: string[] | undefined;

			const pi = {
				setLabel: () => {},
				on: (name: string, fn: (ev: unknown, ctx: unknown) => void) => events.set(name, fn),
				registerCommand: (name: string, spec: { handler: (args: string, ctx: unknown) => Promise<void> }) =>
					commands.set(name, spec.handler),
				appendEntry: (type: string, data: unknown) => {
					appended.push({ type, data });
					nextAppendGate?.resolve();
				},
			};
			composerPredictionMulti(pi as never);

			const entries: SessionEntryLike[] = [
				{ type: "message", id: "u1", message: { role: "user", content: "status?" } },
				{ type: "message", id: "a1", message: { role: "assistant", content: "All tests pass." } },
			];
			const ctx = {
				hasUI: true,
				isIdle: () => true,
				modelRegistry: { getAvailable: () => [] },
				sessionManager: { getEntries: () => entries },
				runEphemeralTurn: async () => ({
					replyText: "push the branch\nopen a PR",
					assistantMessage: {
						model: "gemini-4-neon",
						usage: { input: 90, cacheRead: 15_000, output: 12 },
					},
				}),
				ui: {
					composer: { addKeyHandler: () => () => {} },
					setWidget: (_k: string, lines: string[] | undefined) => {
						widgetLines = lines;
					},
					setStatus: () => {},
					notify: (msg: string) => notices.push(msg),
					getEditorText: () => "",
					setEditorText: () => {},
				},
			};

			await commands.get("pm")?.("native", ctx);
			expect(loadConfig(defaultConfigPath()).model).toBe("native");

			await commands.get("pm")?.("test", ctx);
			expect(notices.at(-1)).toContain("via native · gemini-4-neon");
			expect(notices.at(-1)).toContain("cacheRead=15,000");
			expect(widgetLines?.[0]).toContain("Suggestions (2) via native · gemini-4-neon");
			expect(appended.at(-1)?.type).toBe(CUSTOM_ENTRY_TYPE);

			// agent_end triggers native prediction on a fresh anchor
			entries.push({ type: "message", id: "a2", message: { role: "assistant", content: "Next step done." } });
			nextAppendGate = Promise.withResolvers<void>();
			events.get("agent_end")?.({}, ctx);
			await nextAppendGate.promise;
			expect(appended.length).toBeGreaterThanOrEqual(2);

			// /pm off removes model from saved config
			await commands.get("pm")?.("off", ctx);
			expect(loadConfig(defaultConfigPath()).model).toBeUndefined();
		} finally {
			if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
			else process.env.XDG_CONFIG_HOME = prevXdg;
			if (prevModel === undefined) delete process.env.OMP_PREDICTION_MODEL;
			else process.env.OMP_PREDICTION_MODEL = prevModel;
		}
	});
});

describe("picker state & inline edit helpers", () => {
	test("applyTextEdit inserts, replaces, and rejects stale edits", () => {
		const inserted = applyTextEdit({ text: "Run tests", cursor: 9 }, { from: 9, to: 9, text: " now", cursor: 13, len: 9 });
		expect(inserted).toEqual({ text: "Run tests now", cursor: 13 });

		const replaced = applyTextEdit({ text: "Run tests now", cursor: 13 }, { from: 4, to: 9, text: "lint", cursor: 8, len: 13 });
		expect(replaced).toEqual({ text: "Run lint now", cursor: 8 });

		const stale = applyTextEdit({ text: "abc", cursor: 3 }, { from: 0, to: 1, text: "x", cursor: 1, len: 99 });
		expect(stale).toBeUndefined();
	});

	test("toggle, select-all, inline edit, and edited-item selection flow", () => {
		let s = createPickerState(["First suggestion", "Second suggestion", "Third suggestion"]);
		expect(getSelectedPickerItems(s)).toEqual([]);
		expect(getSelectedPickerItems(s, true)).toEqual(["First suggestion"]);

		s = togglePickerIndex(s, 1);
		expect(getSelectedPickerItems(s)).toEqual(["Second suggestion"]);

		s = commitPickerEdit(s, 0, "  First suggestion (updated)  ");
		expect(isItemEdited(s, 0)).toBe(true);
		expect(isItemEdited(s, 1)).toBe(false);
		expect(getSelectedPickerItems(s)).toEqual(["First suggestion (updated)", "Second suggestion"]);
		expect(formatCombinedPrompts(getSelectedPickerItems(s))).toBe("1. First suggestion (updated)\n2. Second suggestion");

		// Empty edit is ignored
		const unchanged = commitPickerEdit(s, 0, "   ");
		expect(unchanged.items[0]).toBe("First suggestion (updated)");

		// Select all toggles all on, then all off
		s = toggleAllPickerItems(s);
		expect(s.selected).toEqual([true, true, true]);
		expect(formatCombinedPrompts(s.items)).toBe("1. First suggestion (updated)\n2. Second suggestion\n3. Third suggestion");

		s = toggleAllPickerItems(s);
		expect(s.selected).toEqual([false, false, false]);
	});

	test("movePickerItem reorders items, ids, selection, originals, and cursor in lockstep", () => {
		let s = createPickerState(["Alpha", "Beta", "Gamma"]);
		s = togglePickerIndex(s, 0); // select Alpha
		s = commitPickerEdit(s, 2, "Gamma edited"); // edit + select Gamma

		// Move Gamma edited (index 2) to top (index 0)
		s = movePickerItem(s, 2, 0);
		expect(s.items).toEqual(["Gamma edited", "Alpha", "Beta"]);
		expect(s.ids).toEqual(["item-2", "item-0", "item-1"]);
		expect(s.selected).toEqual([true, true, false]);
		expect(s.cursor).toBe(0);
		expect(isItemEdited(s, 0)).toBe(true);
		expect(isItemEdited(s, 1)).toBe(false);
		expect(getSelectedPickerItems(s)).toEqual(["Gamma edited", "Alpha"]);
		expect(formatCombinedPrompts(getSelectedPickerItems(s))).toBe("1. Gamma edited\n2. Alpha");

		// Out-of-bounds or no-op moves leave state untouched
		expect(movePickerItem(s, 0, 0)).toBe(s);
		expect(movePickerItem(s, -1, 1)).toBe(s);
		expect(movePickerItem(s, 0, 99)).toBe(s);
	});

	test("Tab on empty composer with zero cached predictions intercepts and triggers on-demand native prediction", async () => {
		const prevModel = process.env.OMP_PREDICTION_MODEL;
		delete process.env.OMP_PREDICTION_MODEL;
		try {
			const events = new Map<string, (event: unknown, ctx: unknown) => void>();
			let keyHandler: ((key: { id: string; kind?: string }) => boolean) | undefined;
			let ephemeralCalls = 0;
			const appended: Array<{ type: string; data: { choices?: string[] } }> = [];
			const notifications: string[] = [];
			const { promise: appendedReady, resolve: onAppended } = Promise.withResolvers<void>();
			const pi = {
				setLabel: () => {},
				on: (name: string, fn: (event: unknown, ctx: unknown) => void) => events.set(name, fn),
				registerCommand: () => {},
				registerShortcut: () => {},
				appendEntry: (type: string, data: { choices?: string[] }) => {
					appended.push({ type, data });
					onAppended();
				},
			};
			const entries: SessionEntryLike[] = [
				{ type: "message", message: { role: "user", content: "Check the build" } },
				{ type: "message", message: { role: "assistant", content: "Build passed." } },
			];
			const ctx = {
				hasUI: true,
				isIdle: () => true,
				sessionManager: { getEntries: () => entries },
				modelRegistry: {},
				runEphemeralTurn: async () => {
					ephemeralCalls += 1;
					return {
						replyText: "1. Run tests\n2. Push branch\n3. Write release notes",
						assistantMessage: { model: "session-model" },
					};
				},
				ui: {
					getEditorText: () => "",
					setEditorText: () => {},
					setWidget: () => {},
					setStatus: () => {},
					notify: (msg: string) => notifications.push(msg),
					composer: {
						addKeyHandler: (fn: (key: { id: string; kind?: string }) => boolean) => {
							keyHandler = fn;
							return () => {};
						},
					},
				},
			};

			composerPredictionMulti(pi as never);
			events.get("session_start")?.({}, ctx);

			// Pressing Tab on empty composer with no cached predictions consumes Tab and fetches via runEphemeralTurn
			expect(keyHandler?.({ id: "tab", kind: "press" })).toBe(true);
			await appendedReady;
			expect(ephemeralCalls).toBe(1);
			expect(appended.length).toBe(1);
			expect(appended[0]?.type).toBe(CUSTOM_ENTRY_TYPE);
			expect(appended[0]?.data.choices).toEqual([
				"Run tests",
				"Push branch",
				"Write release notes",
			]);
		} finally {
			if (prevModel === undefined) delete process.env.OMP_PREDICTION_MODEL;
			else process.env.OMP_PREDICTION_MODEL = prevModel;
		}
	});
});