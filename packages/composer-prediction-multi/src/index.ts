import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import {
	CUSTOM_ENTRY_TYPE,
	extractLatestPredictions,
	hasWarmContext,
	isTurnZero,
	mergeIntoComposer,
	type PredictionSet,
	renderSuggestionsWidget,
	resolvePickedPredictions,
	type SessionEntryLike,
	selectAllOptionLabel,
	WIDGET_KEY,
	wrapWithDeep,
} from "./helpers";
import {
	defaultLogPath,
	type EphemeralTurnRunner,
	fetchFastPredictions,
	fetchNativePredictions,
	getConfiguredModelSpec,
	isNativeModelSpec,
	logDiagnostic,
	type ModelRegistryLike,
	NATIVE_MODEL_SPEC,
	resolvePredictionModel,
	saveConfig,
} from "./predictor";

export const PICK_KEY = "alt+s";
export const ALL_KEY = "alt+e";
export const DEEP_KEY = "alt+d";
const STATUS_KEY = "composer-prediction-multi";
const DEEP_HINT_STATUS_KEY = "composer-deep-hint";

export default function composerPredictionMulti(pi: ExtensionAPI): void {
	pi.setLabel("composer-prediction-multi");

	let removeKeyHandler: (() => void) | undefined;
	let removeTerminalInput: (() => void) | undefined;
	let pickerOpen = false;
	let pickerAbort: AbortController | undefined;
	let widgetVisible = false;

	const isEscapeSequence = (data: string): boolean =>
		data === "\x1b" || data === "\x1b[27u" || data === "\x1b[27;1u" || data === "\x1b[27;1:1u";
	let pendingPredictionAbort: AbortController | undefined;
	let lastPredictedAnchor: string | undefined;

	const setStatusPill = (ctx: Pick<ExtensionContext, "hasUI" | "ui">, text: string | undefined): void => {
		if (!ctx.hasUI) return;
		if (typeof ctx.ui.setStatus === "function") {
			ctx.ui.setStatus(STATUS_KEY, text);
		}
	};

	const updateDeepHintPill = (ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager">): void => {
		if (!ctx.hasUI || typeof ctx.ui.setStatus !== "function") return;
		const entries = ctx.sessionManager.getEntries() as readonly SessionEntryLike[];
		ctx.ui.setStatus(DEEP_HINT_STATUS_KEY, isTurnZero(entries) ? "Alt+D /deep" : undefined);
	};

	const prefixDeepInComposer = (ctx: Pick<ExtensionContext, "hasUI" | "ui">): void => {
		if (!ctx.hasUI) return;
		hideWidget(ctx);
		ctx.ui.setEditorText(wrapWithDeep(ctx.ui.getEditorText()));
	};

	const cancelPendingPrediction = (): void => {
		pendingPredictionAbort?.abort();
		pendingPredictionAbort = undefined;
	};

	const closePicker = (): void => {
		pickerAbort?.abort();
		pickerAbort = undefined;
		pickerOpen = false;
	};

	const predictionAnchorKey = (entries: readonly SessionEntryLike[]): string => {
		for (let i = entries.length - 1; i >= 0; i--) {
			const entry = entries[i];
			if (entry?.type === "message" || entry?.type === "compaction") {
				return `${entry.type}:${entry.id ?? i}`;
			}
		}
		return "empty";
	};

	const triggerFastPrediction = (
		ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager" | "modelRegistry"> & {
			runEphemeralTurn?: EphemeralTurnRunner;
		},
	): void => {
		if (!ctx.hasUI) return;
		const modelSpec = getConfiguredModelSpec();
		if (!modelSpec) return;

		const entries = ctx.sessionManager.getEntries() as readonly SessionEntryLike[];
		const anchor = predictionAnchorKey(entries);
		if (anchor === lastPredictedAnchor) return;
		const nativeMode = isNativeModelSpec(modelSpec);
		if (nativeMode && typeof ctx.runEphemeralTurn !== "function") {
			logDiagnostic("skip: native mode requested but ctx.runEphemeralTurn is unavailable");
			return;
		}
		lastPredictedAnchor = anchor;

		cancelPendingPrediction();
		const controller = new AbortController();
		pendingPredictionAbort = controller;
		const registry = ctx.modelRegistry as unknown as ModelRegistryLike;

		setStatusPill(ctx, "💡 predicting…");
		const onRetry = () => {
			if (!controller.signal.aborted) setStatusPill(ctx, "💡 retrying…");
		};
		const request = nativeMode
			? fetchNativePredictions(ctx.runEphemeralTurn as EphemeralTurnRunner, entries, controller.signal, onRetry)
			: fetchFastPredictions(registry, modelSpec, entries, controller.signal, onRetry);

		void request
			.then(result => {
				if (controller.signal.aborted) return;
				if (!result || result.choices.length === 0) {
					setStatusPill(ctx, undefined);
					return;
				}
				pi.appendEntry(CUSTOM_ENTRY_TYPE, { choices: result.choices, model: result.modelLabel });
				showSuggestionsWidget(ctx, result.choices, result.modelLabel);
			})
			.catch(err => {
				if (!controller.signal.aborted) {
					logDiagnostic(`exception: ${modelSpec}: ${String(err)}`);
					setStatusPill(ctx, "💡 retry (Alt+S)");
				}
				if (lastPredictedAnchor === anchor) lastPredictedAnchor = undefined;
			})
			.finally(() => {
				if (pendingPredictionAbort === controller) pendingPredictionAbort = undefined;
			});
	};

	const handlePostCompaction = (
		ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager" | "modelRegistry" | "isIdle"> & {
			runEphemeralTurn?: EphemeralTurnRunner;
		},
	): void => {
		const saved = getPredictionSet(ctx);
		showSuggestionsWidget(ctx, saved.choices, saved.sourceModel);
		if (typeof ctx.isIdle !== "function" || ctx.isIdle()) {
			triggerFastPrediction(ctx);
		}
	};

	const getPredictionSet = (ctx: Pick<ExtensionContext, "sessionManager">): PredictionSet => {
		const entries = ctx.sessionManager.getEntries() as readonly SessionEntryLike[];
		return extractLatestPredictions(entries);
	};

	const hideWidget = (ctx: Pick<ExtensionContext, "hasUI" | "ui">): void => {
		if (!widgetVisible) return;
		widgetVisible = false;
		if (ctx.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	};

	const showSuggestionsWidget = (
		ctx: Pick<ExtensionContext, "hasUI" | "ui">,
		choices: readonly string[],
		sourceModel?: string,
	): void => {
		if (!ctx.hasUI) return;
		setStatusPill(ctx, choices.length > 0 ? `💡 ${choices.length} (Alt+S)` : undefined);
		if (pickerOpen) return;
		const lines = renderSuggestionsWidget(choices, sourceModel);
		widgetVisible = Boolean(lines);
		ctx.ui.setWidget(WIDGET_KEY, lines, { placement: "aboveEditor" });
	};

	const requestPredictionsNow = async (
		ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager" | "modelRegistry"> & {
			isIdle?: () => boolean;
			runEphemeralTurn?: EphemeralTurnRunner;
		},
		signal?: AbortSignal,
	): Promise<{ choices: readonly string[]; sourceModel?: string; error?: string }> => {
		if (typeof ctx.isIdle === "function" && !ctx.isIdle()) {
			return { choices: [], error: "Agent is still working — press r once the turn finishes." };
		}
		const entries = ctx.sessionManager.getEntries() as readonly SessionEntryLike[];
		const modelSpec = getConfiguredModelSpec();
		const useNative = !modelSpec || isNativeModelSpec(modelSpec);
		if (useNative && typeof ctx.runEphemeralTurn !== "function") {
			return { choices: [], error: "No prediction runner available for this session." };
		}

		cancelPendingPrediction();
		setStatusPill(ctx, "💡 predicting…");
		const onRetry = () => {
			if (!signal?.aborted) setStatusPill(ctx, "💡 retrying…");
		};
		try {
			const result = useNative
				? await fetchNativePredictions(ctx.runEphemeralTurn as EphemeralTurnRunner, entries, signal, onRetry)
				: await fetchFastPredictions(
					ctx.modelRegistry as unknown as ModelRegistryLike,
					modelSpec,
					entries,
					signal,
					onRetry,
				);
			if (signal?.aborted) return { choices: [] };
			if (!result || result.choices.length === 0) {
				setStatusPill(ctx, undefined);
				return { choices: [], error: "No suggestions returned — press r to retry." };
			}
			lastPredictedAnchor = predictionAnchorKey(entries);
			pi.appendEntry(CUSTOM_ENTRY_TYPE, { choices: result.choices, model: result.modelLabel });
			setStatusPill(ctx, `💡 ${result.choices.length} (Alt+S)`);
			return { choices: result.choices, sourceModel: result.modelLabel };
		} catch (err) {
			if (signal?.aborted) return { choices: [] };
			setStatusPill(ctx, undefined);
			const msg = err instanceof Error ? err.message : String(err);
			const isTimeout =
				err instanceof Error && (err.name === "TimeoutError" || /timed? out|abort/i.test(err.message));
			return {
				choices: [],
				error: isTimeout ? "Prediction timed out — press r to retry." : `Prediction failed: ${msg}`,
			};
		}
	};

	const openCheckboxPicker = async (
		ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager" | "modelRegistry"> & {
			isIdle?: () => boolean;
			runEphemeralTurn?: EphemeralTurnRunner;
		},
	): Promise<void> => {
		if (!ctx.hasUI || pickerOpen) return;
		const { choices, sourceModel } = getPredictionSet(ctx);
		const hasCustomUi = typeof ctx.ui.custom === "function";
		if (choices.length === 0 && !hasCustomUi) {
			const modelSpec = getConfiguredModelSpec();
			if (modelSpec) {
				lastPredictedAnchor = undefined;
				ctx.ui.notify(`Generating predictions via ${modelSpec}…`, "info");
				triggerFastPrediction(ctx);
				return;
			}
			if (typeof ctx.runEphemeralTurn === "function") {
				ctx.ui.notify("Generating predictions…", "info");
				const fresh = await requestPredictionsNow(ctx);
				if (fresh.choices.length > 0) {
					showSuggestionsWidget(ctx, fresh.choices, fresh.sourceModel);
				} else if (fresh.error) {
					ctx.ui.notify(fresh.error, "warning");
				}
				return;
			}
			ctx.ui.notify("No composer predictions available for the current turn.", "info");
			return;
		}
		hideWidget(ctx);
		if (!hasCustomUi && (choices.length === 1 || !ctx.ui.askDialog)) {
			ctx.ui.setEditorText(mergeIntoComposer(ctx.ui.getEditorText(), choices, choices));
			return;
		}

		pickerOpen = true;
		const controller = new AbortController();
		pickerAbort = controller;
		try {
			if (hasCustomUi) {
				try {
					// @oh-my-pi/pi-tui is host-injected inside the omp binary and absent during standalone bun test runs.
					const { openPredictionPicker } = await import("./picker");
					const entries = ctx.sessionManager.getEntries() as readonly SessionEntryLike[];
					const outcome = await openPredictionPicker(ctx, choices, {
						abortSignal: controller.signal,
						sourceModel,
						showReuse: hasWarmContext(entries),
						onRefresh: signal => requestPredictionsNow(ctx, signal),
					});
					if (!outcome || outcome.picked.length === 0) return;
					if (outcome.mode === "reuse") {
						ctx.ui.setEditorText("/reuse");
						return;
					}
					const merged = mergeIntoComposer(ctx.ui.getEditorText(), [...choices, ...outcome.allItems], outcome.picked);
					ctx.ui.setEditorText(outcome.mode === "deep" ? wrapWithDeep(merged) : merged);
					return;
				} catch (err) {
					// Fall back to askDialog if host lacks @oh-my-pi/pi-tui JSX runtime.
					if (!ctx.ui.askDialog || choices.length === 0) throw err;
				}
			}

			if (!ctx.ui.askDialog || choices.length === 0) return;
			const res = await ctx.ui.askDialog(
				[
					{
						id: "predictions",
						header: "Next prompt",
						question: "Select one or more suggested prompts (Space toggle, Enter insert, Esc close):",
						multi: true,
						options: [
							{ label: selectAllOptionLabel(choices.length), description: "Include every suggestion below" },
							...choices.map(choice => ({ label: choice })),
						],
					},
				],
				{ signal: controller.signal },
			);
			if (!res || res.kind !== "submit") return;
			const answer = res.results[0];
			if (!answer) return;

			const picked = resolvePickedPredictions(choices, answer.selectedOptions, answer.customInput, answer.note);
			if (picked.length === 0) return;

			ctx.ui.setEditorText(mergeIntoComposer(ctx.ui.getEditorText(), choices, picked));
		} finally {
			if (pickerAbort === controller) pickerAbort = undefined;
			pickerOpen = false;
		}
	};

	const insertAll = (ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager">): void => {
		if (!ctx.hasUI) return;
		const { choices } = getPredictionSet(ctx);
		if (choices.length === 0) {
			ctx.ui.notify("No composer predictions available for the current turn.", "info");
			return;
		}
		hideWidget(ctx);
		ctx.ui.setEditorText(mergeIntoComposer(ctx.ui.getEditorText(), choices, choices));
	};

	const attachComposer = (
		ctx: Pick<ExtensionContext, "hasUI" | "ui" | "sessionManager" | "modelRegistry" | "isIdle"> & {
			runEphemeralTurn?: EphemeralTurnRunner;
		},
	): void => {
		cancelPendingPrediction();
		closePicker();
		if (!ctx.hasUI) return;
		removeKeyHandler?.();
		removeTerminalInput?.();
		if (typeof ctx.ui.onTerminalInput === "function") {
			removeTerminalInput = ctx.ui.onTerminalInput(data => {
				if (!isEscapeSequence(data)) return undefined;
				if (pickerAbort) {
					closePicker();
					return { consume: true };
				}
				if (widgetVisible) {
					hideWidget(ctx);
					return { consume: true };
				}
				return undefined;
			});
		}
		removeKeyHandler = ctx.ui.composer.addKeyHandler(key => {
			if (key.kind === "release") return false;
			if (key.id === PICK_KEY) {
				void openCheckboxPicker(ctx);
				return true;
			}
			if (key.id === ALL_KEY) {
				insertAll(ctx);
				return true;
			}
			if (key.id === DEEP_KEY) {
				prefixDeepInComposer(ctx);
				return true;
			}
			if (key.id === "tab") {
				const draft = ctx.ui.getEditorText();
				const { choices } = getPredictionSet(ctx);
				if (draft.trim() === "") {
					if (widgetVisible && choices.length === 1 && typeof ctx.ui.custom !== "function") {
						hideWidget(ctx);
						ctx.ui.setEditorText(choices[0]);
						return true;
					}
					void openCheckboxPicker(ctx);
					return true;
				}
				if (choices.length >= 2 && choices.includes(draft)) {
					void openCheckboxPicker(ctx);
					return true;
				}
			}
			if (key.id === "escape") {
				if (pickerAbort) {
					closePicker();
					return true;
				}
				if (widgetVisible) {
					hideWidget(ctx);
					return true;
				}
			}
			return false;
		});
		updateDeepHintPill(ctx);
		const saved = getPredictionSet(ctx);
		showSuggestionsWidget(ctx, saved.choices, saved.sourceModel);
		if (saved.choices.length === 0 && (typeof ctx.isIdle !== "function" || ctx.isIdle())) {
			triggerFastPrediction(ctx);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		lastPredictedAnchor = undefined;
		attachComposer(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		lastPredictedAnchor = undefined;
		attachComposer(ctx);
	});

	pi.on("session_tree", (_event, ctx) => {
		lastPredictedAnchor = undefined;
		const saved = getPredictionSet(ctx);
		showSuggestionsWidget(ctx, saved.choices, saved.sourceModel);
		if (saved.choices.length === 0 && (typeof ctx.isIdle !== "function" || ctx.isIdle())) {
			triggerFastPrediction(ctx);
		}
	});

	pi.on("session_compact", (_event, ctx) => {
		handlePostCompaction(ctx);
	});

	pi.on("auto_compaction_end", (event, ctx) => {
		if (event.aborted || event.willRetry) return;
		handlePostCompaction(ctx);
	});

	pi.on("agent_start", (_event, ctx) => {
		cancelPendingPrediction();
		closePicker();
		hideWidget(ctx);
		setStatusPill(ctx, undefined);
		if (ctx.hasUI && typeof ctx.ui.setStatus === "function") {
			ctx.ui.setStatus(DEEP_HINT_STATUS_KEY, undefined);
		}
	});

	pi.on("agent_end", (_event, ctx) => {
		triggerFastPrediction(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		cancelPendingPrediction();
		removeKeyHandler?.();
		removeKeyHandler = undefined;
		hideWidget(ctx);
	});

	pi.registerCommand("pp", {
		description: "Pick multiple composer predictions with checkboxes (Space to toggle)",
		handler: async (_args, ctx) => {
			await openCheckboxPicker(ctx);
		},
	});

	pi.registerCommand("pa", {
		description: "Insert all current composer predictions as a numbered list",
		handler: async (_args, ctx) => {
			insertAll(ctx);
		},
	});

	pi.registerCommand("pm", {
		description: "Configure prediction model (/pm <native|model|off|test>)",
		handler: async (args, ctx) => {
			const arg = args.trim();
			const registry = ctx.modelRegistry as unknown as ModelRegistryLike;
			const available = registry.getAvailable();

			if (arg.toLowerCase() === "test") {
				const spec = getConfiguredModelSpec();
				if (!spec) {
					ctx.ui.notify("No prediction model configured (run /pm native or /pm <model> first).", "info");
					return;
				}
				ctx.ui.notify(`Testing prediction model ${spec}…`, "info");
				try {
					const entries = ctx.sessionManager.getEntries() as readonly SessionEntryLike[];
					let result;
					if (isNativeModelSpec(spec)) {
						const runner =
							"runEphemeralTurn" in ctx && typeof ctx.runEphemeralTurn === "function"
								? (ctx.runEphemeralTurn as EphemeralTurnRunner)
								: undefined;
						if (!runner) {
							ctx.ui.notify("ctx.runEphemeralTurn is unavailable in this OMP version.", "error");
							return;
						}
						result = await fetchNativePredictions(runner, entries);
					} else {
						result = await fetchFastPredictions(registry, spec, entries);
					}
					if (!result || result.choices.length === 0) {
						ctx.ui.notify(`Prediction test returned no choices. See ${defaultLogPath()}`, "warning");
						return;
					}
					pi.appendEntry(CUSTOM_ENTRY_TYPE, { choices: result.choices, model: result.modelLabel });
					showSuggestionsWidget(ctx, result.choices, result.modelLabel);
					const cacheSuffix =
						typeof result.cacheRead === "number" ? `, cacheRead=${result.cacheRead.toLocaleString()}` : "";
					ctx.ui.notify(
						`OK: ${result.choices.length} suggestions via ${result.modelLabel} (${result.latencyMs ?? 0}ms${cacheSuffix}).`,
						"info",
					);
				} catch (err) {
					logDiagnostic(`test exception: ${spec}: ${String(err)}`);
					ctx.ui.notify(`Prediction test failed: ${String(err)}`, "error");
				}
				return;
			}

			if (arg.toLowerCase() === "off") {
				saveConfig({ model: undefined });
				cancelPendingPrediction();
				ctx.ui.notify("Custom prediction model disabled (using OMP built-in predictions).", "info");
				return;
			}

			if (isNativeModelSpec(arg)) {
				saveConfig({ model: NATIVE_MODEL_SPEC });
				ctx.ui.notify("Prediction model set to native (session model with prompt-cache hits, persisted).", "info");
				return;
			}

			if (arg) {
				const matched = resolvePredictionModel(available, arg);
				if (!matched) {
					ctx.ui.notify(`Model "${arg}" not found in available models.`, "warning");
					return;
				}
				const spec = `${matched.provider}/${matched.id}`;
				saveConfig({ model: spec });
				ctx.ui.notify(`Prediction model set to ${spec} (persisted).`, "info");
				return;
			}

			if (!ctx.hasUI) return;
			const current = getConfiguredModelSpec();
			const offLabel = "off — use OMP built-in predictions";
			const nativeLabel = "native — session model via runEphemeralTurn (prompt-cache hit)";
			const modelLabels = available.map(m => `${m.provider}/${m.id}`);
			const picked = await ctx.ui.select(
				`Prediction model (current: ${current ?? "built-in"})`,
				[nativeLabel, offLabel, ...modelLabels],
			);
			if (!picked) return;
			if (picked === offLabel) {
				saveConfig({ model: undefined });
				cancelPendingPrediction();
				ctx.ui.notify("Custom prediction model disabled (using OMP built-in predictions).", "info");
			} else if (picked === nativeLabel) {
				saveConfig({ model: NATIVE_MODEL_SPEC });
				ctx.ui.notify("Prediction model set to native (session model with prompt-cache hits, persisted).", "info");
			} else {
				saveConfig({ model: picked });
				ctx.ui.notify(`Prediction model set to ${picked} (persisted).`, "info");
			}
		},
	});
}
