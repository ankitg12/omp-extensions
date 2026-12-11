/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { For, Show, signal, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { copyToClipboard } from "./clipboard";
import {
	applyTextEdit,
	commitPickerEdit,
	createPickerState,
	formatCombinedPrompts,
	getSelectedPickerItems,
	isItemEdited,
	movePickerItem,
	toggleAllPickerItems,
	togglePickerIndex,
	type EditableLine,
} from "./helpers";

export interface PickerOutcome {
	readonly picked: string[];
	readonly allItems: string[];
	readonly mode?: "insert" | "deep" | "reuse";
}

export interface PickerRefreshResult {
	readonly choices: readonly string[];
	readonly sourceModel?: string;
	readonly error?: string;
}

export interface PickerOptions {
	readonly abortSignal?: AbortSignal;
	readonly sourceModel?: string;
	readonly showReuse?: boolean;
	readonly onRefresh?: (signal: AbortSignal) => Promise<PickerRefreshResult>;
}

export async function openPredictionPicker(
	ctx: ExtensionContext,
	choices: readonly string[],
	options: PickerOptions = {},
): Promise<PickerOutcome | undefined> {
	if (typeof ctx.ui.custom !== "function") return undefined;
	const { abortSignal, onRefresh, showReuse = false } = options;

	return ctx.ui.custom<PickerOutcome | undefined>((ui, _theme, keybindings, done) => {
		const state = signal(createPickerState(choices));
		const editingId = signal<string | undefined>(undefined);
		const grabbedId = signal<string | undefined>(undefined);
		const editLine = signal<EditableLine>({ text: "", cursor: 0 });
		const notice = signal<string>("");
		const loading = signal(false);
		const errorMsg = signal<string>("");
		const sourceModel = signal<string>(options.sourceModel ?? "");
		let rootNode: UiNode | null = null;
		let noticeTimer: NodeJS.Timeout | undefined;
		let refreshAbort: AbortController | undefined;
		let closed = false;

		const showNotice = (msg: string, level: "info" | "warning" = "info") => {
			notice.set(msg);
			clearTimeout(noticeTimer);
			noticeTimer = setTimeout(() => notice.set(""), 2500);
			if (level === "warning") ctx.ui.notify(msg, "warning");
		};

		const cleanup = () => {
			closed = true;
			clearTimeout(noticeTimer);
			refreshAbort?.abort();
			refreshAbort = undefined;
			if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
		};

		const runRefresh = async () => {
			if (!onRefresh || loading() || closed) return;
			editingId.set(undefined);
			grabbedId.set(undefined);
			refreshAbort?.abort();
			const controller = new AbortController();
			refreshAbort = controller;
			loading.set(true);
			errorMsg.set("");
			try {
				const res = await onRefresh(controller.signal);
				if (closed || controller.signal.aborted) return;
				if (res.sourceModel) sourceModel.set(res.sourceModel);
				if (res.choices.length > 0) {
					state.set(createPickerState(res.choices));
					showNotice(`Loaded ${res.choices.length} suggestion${res.choices.length === 1 ? "" : "s"}`);
					focusRoot();
				} else {
					errorMsg.set(res.error || "No suggestions returned — press r to retry.");
				}
			} catch (err) {
				if (closed || controller.signal.aborted) return;
				const msg = err instanceof Error ? err.message : String(err);
				errorMsg.set(msg || "Prediction request failed — press r to retry.");
			} finally {
				if (refreshAbort === controller) refreshAbort = undefined;
				loading.set(false);
			}
		};

		if (choices.length === 0 && onRefresh) {
			void runRefresh();
		}

		const finish = (outcome: PickerOutcome | undefined) => {
			cleanup();
			done(outcome);
		};

		const onAbort = () => finish(undefined);
		if (abortSignal) {
			if (abortSignal.aborted) {
				finish(undefined);
			} else {
				abortSignal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const focusRoot = () => {
			if (rootNode && typeof ui?.focus === "function") ui.focus(rootNode);
		};

		const indexOfId = (id: string): number => state().ids.indexOf(id);

		const moveByDelta = (fromIdx: number, delta: number) => {
			const s = state();
			const toIdx = fromIdx + delta;
			if (toIdx < 0 || toIdx >= s.items.length) return;
			state.set(movePickerItem(s, fromIdx, toIdx));
		};

		const startEdit = (idx: number) => {
			const s = state();
			const id = s.ids[idx];
			if (!id) return;
			grabbedId.set(undefined);
			const current = s.items[idx] ?? "";
			state.set({ ...s, cursor: idx });
			editLine.set({ text: current, cursor: current.length });
			editingId.set(id);
		};

		const saveEdit = (id: string) => {
			const idx = indexOfId(id);
			if (idx >= 0) {
				state.set(commitPickerEdit(state(), idx, editLine().text));
				showNotice(`Updated suggestion #${idx + 1}`);
			}
			editingId.set(undefined);
			focusRoot();
		};

		const cancelEdit = () => {
			editingId.set(undefined);
			focusRoot();
		};

		const placeGrabbedAt = (targetIdx: number) => {
			const gId = grabbedId();
			if (!gId) return;
			const s = state();
			const fromIdx = s.ids.indexOf(gId);
			grabbedId.set(undefined);
			if (fromIdx < 0 || targetIdx < 0 || targetIdx >= s.items.length) return;
			if (fromIdx !== targetIdx) {
				state.set(movePickerItem(s, fromIdx, targetIdx));
				showNotice(`Moved suggestion to #${targetIdx + 1}`);
			}
		};

		const copyItems = (items: readonly string[], label: string) => {
			const text = formatCombinedPrompts(items);
			const res = copyToClipboard(text);
			if (res.ok) {
				showNotice(`Copied ${label}`);
			} else {
				showNotice(res.error ?? "Clipboard copy failed", "warning");
			}
		};

		const submit = (mode: "insert" | "deep" = "insert") => {
			const s = state();
			const picked = getSelectedPickerItems(s, true);
			if (picked.length === 0) {
				finish(undefined);
				return;
			}
			finish({ picked, allItems: [...s.items], mode });
		};

		const submitReuse = () => {
			const s = state();
			finish({ picked: ["/reuse"], allItems: [...s.items], mode: "reuse" });
		};

		const handleAction = (act: string) => {
			if (act === "cancel") {
				finish(undefined);
				return;
			}
			if (act === "insert") {
				submit("insert");
				return;
			}
			if (act === "insert-deep") {
				submit("deep");
				return;
			}
			if (act === "insert-reuse") {
				submitReuse();
				return;
			}
			if (act === "toggle-all") {
				state.set(toggleAllPickerItems(state()));
				return;
			}
			if (act === "copy-all") {
				const s = state();
				copyItems(s.items, `all ${s.items.length} suggestions`);
				return;
			}
			if (act === "copy-selected") {
				const s = state();
				const picked = getSelectedPickerItems(s, true);
				copyItems(picked, picked.length === 1 ? "1 suggestion" : `${picked.length} suggestions`);
				return;
			}
			if (act === "refresh") {
				void runRefresh();
				return;
			}
			if (act === "cancel-edit") {
				cancelEdit();
				return;
			}
			if (act.startsWith("toggle:")) {
				const idx = indexOfId(act.slice("toggle:".length));
				if (idx >= 0) state.set(togglePickerIndex(state(), idx));
				return;
			}
			if (act.startsWith("row-click:")) {
				const id = act.slice("row-click:".length);
				const idx = indexOfId(id);
				if (idx < 0) return;
				if (grabbedId() !== undefined) {
					placeGrabbedAt(idx);
				} else {
					state.set(togglePickerIndex(state(), idx));
				}
				return;
			}
			if (act.startsWith("grab:")) {
				const id = act.slice("grab:".length);
				const idx = indexOfId(id);
				if (idx < 0) return;
				const current = grabbedId();
				if (current === undefined) {
					grabbedId.set(id);
					state.set({ ...state(), cursor: idx });
					showNotice("Click any row (↳) or press ↑/↓ to move · Enter/Esc drops");
				} else if (current === id) {
					grabbedId.set(undefined);
				} else {
					placeGrabbedAt(idx);
				}
				return;
			}
			if (act.startsWith("move-up:")) {
				const idx = indexOfId(act.slice("move-up:".length));
				if (idx > 0) moveByDelta(idx, -1);
				return;
			}
			if (act.startsWith("move-down:")) {
				const idx = indexOfId(act.slice("move-down:".length));
				if (idx >= 0) moveByDelta(idx, 1);
				return;
			}
			if (act.startsWith("edit:")) {
				const idx = indexOfId(act.slice("edit:".length));
				if (idx >= 0) startEdit(idx);
				return;
			}
			if (act.startsWith("save-edit:")) {
				saveEdit(act.slice("save-edit:".length));
				return;
			}
			if (act.startsWith("copy:")) {
				const idx = indexOfId(act.slice("copy:".length));
				const item = state().items[idx];
				if (item) copyItems([item], `suggestion #${idx + 1}`);
			}
		};

		const handleKey = (key: KeyEvent): boolean => {
			if (editingId() !== undefined) return false;
			if (key.kind === "release") return false;

			const s = state();
			const count = s.items.length;
			const activeGrab = grabbedId();
			if (activeGrab !== undefined) {
				const gIdx = s.ids.indexOf(activeGrab);
				if (key.id === "up" || key.id === "k") {
					if (gIdx > 0) moveByDelta(gIdx, -1);
					return true;
				}
				if (key.id === "down" || key.id === "j") {
					if (gIdx >= 0 && gIdx < count - 1) moveByDelta(gIdx, 1);
					return true;
				}
				if (key.id === "enter" || key.id === "space" || key.id === "escape" || key.id === "m") {
					grabbedId.set(undefined);
					if (gIdx >= 0) showNotice(`Placed at #${gIdx + 1}`);
					return true;
				}
			}

			if (key.id === "escape" || keybindings.matches(key, "app.interrupt")) {
				finish(undefined);
				return true;
			}
			if (key.id === "r" && onRefresh) {
				void runRefresh();
				return true;
			}
			if (count === 0) {
				if (key.id === "enter" && onRefresh && !loading()) {
					void runRefresh();
					return true;
				}
				return false;
			}
			if (key.id === "enter") {
				submit();
				return true;
			}
			if (key.id === "alt+up" || key.id === "shift+up" || key.id === "shift+k" || key.text === "K") {
				moveByDelta(s.cursor, -1);
				return true;
			}
			if (key.id === "alt+down" || key.id === "shift+down" || key.id === "shift+j" || key.text === "J") {
				moveByDelta(s.cursor, 1);
				return true;
			}
			if (key.id === "m") {
				const id = s.ids[s.cursor];
				if (id && count > 1) {
					grabbedId.set(id);
					showNotice("Press ↑/↓ or click a row (↳) to place · Enter/Esc drops");
				}
				return true;
			}
			if (key.id === "up" || key.id === "k") {
				state.set({ ...s, cursor: (s.cursor - 1 + count) % count });
				return true;
			}
			if (key.id === "down" || key.id === "j") {
				state.set({ ...s, cursor: (s.cursor + 1) % count });
				return true;
			}
			if (key.id === "space") {
				state.set(togglePickerIndex(s, s.cursor));
				return true;
			}
			if (key.id === "a") {
				state.set(toggleAllPickerItems(s));
				return true;
			}
			if (key.id === "e") {
				startEdit(s.cursor);
				return true;
			}
			if (key.id === "d") {
				submit("deep");
				return true;
			}
			if (key.id === "u" && showReuse) {
				submitReuse();
				return true;
			}
			if (key.id === "c") {
				const item = s.items[s.cursor];
				if (item) copyItems([item], `suggestion #${s.cursor + 1}`);
				return true;
			}
			if (key.id === "shift+c" || key.text === "C") {
				copyItems(s.items, `all ${s.items.length} suggestions`);
				return true;
			}
			if (key.id === "y") {
				const picked = getSelectedPickerItems(s, true);
				copyItems(picked, picked.length === 1 ? "1 suggestion" : `${picked.length} suggestions`);
				return true;
			}
			if (key.text && /^[1-9]$/.test(key.text)) {
				const idx = Number.parseInt(key.text, 10) - 1;
				if (idx < count) {
					state.set(togglePickerIndex(s, idx));
					return true;
				}
			}
			return false;
		};

		return (
			<col
				key="pred-multi"
				role="omp.ask"
				gap="sm"
				ref={node => {
					rootNode = node;
				}}
				onAction={handleAction}
				onKey={handleKey}
			>
				<row key="head" align="center" gap="sm" wrap>
					<text key="title" spans={[{ s: "bold", t: "Next prompt" }]} />
					<spacer grow={1} />
					<text
						key="hint"
						spans={() => {
							if (loading()) {
								return [{ s: "accent", t: "Generating predictions… · Esc to cancel" }];
							}
							if (grabbedId() !== undefined) {
								return [{ s: "accent", t: "Moving item — click any row (↳) or ↑/↓ to place · Enter/Esc drops" }];
							}
							if (notice()) {
								return [{ s: "success", t: notice() }];
							}
							const modelTag = sourceModel() ? ` · ${sourceModel()}` : "";
							return [
								{
									s: "muted",
									t: `Space toggle · ⠿/Alt+↑↓ reorder · e edit · c copy · r refresh · d /deep${showReuse ? " · u /reuse" : ""}${modelTag}`,
								},
							];
						}}
					/>
				</row>

				<Show
					when={() => state().items.length > 0}
					fallback={
						<row key="empty-state" align="center" gap="sm" pad="sm">
							<text
								key="empty-text"
								grow={1}
								wrap="word"
								spans={() =>
									loading()
										? [
											{ s: "accent", t: "⏳ Generating next-prompt predictions… " },
											{ s: "muted", t: "(prompt-cache reuse enabled)" },
										]
										: [
											{
												s: errorMsg() ? "warning" : "muted",
												t: errorMsg() || "No predictions available for this turn.",
											},
										]
								}
							/>
							{onRefresh ? (
								<button
									key="retry-empty"
									role="omp.btn"
									size="sm"
									on={true}
									disabled={() => (loading() ? "Generating…" : false)}
									text={() => (loading() ? "Generating…" : "↻ Retry")}
									actions={{ click: "refresh" }}
									title="Generate or retry predictions (r)"
								/>
							) : null}
						</row>
					}
				>
					<col key="items" gap="xs" transition="layout">
						<For each={() => state().ids}>
							{(id, idx) => (
								<Show
									when={() => editingId() === id}
									fallback={
										<row key={`row-${id}`} motionKey={id} align="center" gap="xs">
											<button
												key={`grab-${id}`}
												role="omp.btn"
												variant="quiet"
												size="sm"
												on={() => (grabbedId() === id ? true : undefined)}
												text={() => {
													const g = grabbedId();
													if (g === id) return "⠿";
													return g !== undefined ? "↳" : "⠿";
												}}
												aria={() => (grabbedId() === undefined ? `Pick up suggestion ${idx() + 1} to reorder` : `Drop here at #${idx() + 1}`)}
												actions={{ click: `grab:${id}` }}
												title={() =>
													grabbedId() === id
														? "Drop in place (Enter/Esc)"
														: grabbedId() !== undefined
															? "Drop grabbed suggestion here"
															: "Pick up to move (m), then click target row"
												}
											/>
											<button
												key={`chk-${id}`}
												role="omp.ask.pill"
												size="sm"
												on={() => (state().selected[idx()] ? true : undefined)}
												icon={() => (state().selected[idx()] ? "check" : undefined)}
												text={() => (state().selected[idx()] ? "" : `${idx() + 1}`)}
												aria={() => `Toggle suggestion ${idx() + 1}`}
												actions={{ click: `toggle:${id}` }}
												title="Toggle selection (Space)"
											/>
											<text
												key={`txt-${id}`}
												grow={1}
												wrap="word"
												actions={{ click: `row-click:${id}`, dblclick: `edit:${id}` }}
												spans={() => {
													const s = state();
													const i = idx();
													const active = s.cursor === i;
													const picked = s.selected[i];
													const edited = isItemEdited(s, i);
													const grabbed = grabbedId() === id;
													const out: Array<{ t: string; s?: string }> = [];
													if (grabbed) out.push({ t: "↕ ", s: "accent" });
													else if (active) out.push({ t: "› ", s: "accent" });
													out.push({
														t: s.items[i] ?? "",
														s: grabbed ? "accent" : picked ? "bold" : active ? "accent" : undefined,
													});
													if (edited) out.push({ t: " (edited)", s: "muted" });
													return out;
												}}
											/>
											<button
												key={`up-${id}`}
												role="omp.btn"
												variant="quiet"
												size="sm"
												text="↑"
												disabled={() => (idx() === 0 ? "Already first" : false)}
												aria={() => `Move suggestion ${idx() + 1} up`}
												actions={{ click: `move-up:${id}` }}
												title="Move up (Alt+↑ / K)"
											/>
											<button
												key={`down-${id}`}
												role="omp.btn"
												variant="quiet"
												size="sm"
												text="↓"
												disabled={() => (idx() >= state().items.length - 1 ? "Already last" : false)}
												aria={() => `Move suggestion ${idx() + 1} down`}
												actions={{ click: `move-down:${id}` }}
												title="Move down (Alt+↓ / J)"
											/>
											<button
												key={`edit-btn-${id}`}
												role="omp.btn"
												size="sm"
												icon="pen"
												text=""
												aria={() => `Edit suggestion ${idx() + 1}`}
												actions={{ click: `edit:${id}` }}
												title="Edit suggestion (e or double-click)"
											/>
											<button
												key={`copy-btn-${id}`}
												role="omp.btn"
												size="sm"
												icon="clipboard"
												text=""
												aria={() => `Copy suggestion ${idx() + 1}`}
												actions={{ click: `copy:${id}` }}
												title="Copy suggestion (c)"
											/>
										</row>
									}
								>
									<row key={`edit-row-${id}`} motionKey={id} align="center" gap="xs">
										<input
											key={`edit-input-${id}`}
											prompt={() => `${idx() + 1}. `}
											sendable={false}
											grow={1}
											text={() => editLine().text}
											cursor={() => editLine().cursor}
											ref={node => {
												if (typeof ui?.focus === "function") ui.focus(node);
											}}
											onEdit={edit => {
												const next = applyTextEdit(editLine(), edit);
												if (next) editLine.set(next);
											}}
											onKey={key => {
												if (key.id === "enter") {
													saveEdit(id);
													return true;
												}
												if (key.id === "escape") {
													cancelEdit();
													return true;
												}
												return false;
											}}
										/>
										<button
											key={`save-${id}`}
											role="omp.btn"
											size="sm"
											icon="check"
											text="Save"
											actions={{ click: `save-edit:${id}` }}
											title="Save edit (Enter)"
										/>
										<button
											key={`cancel-edit-${id}`}
											role="omp.btn"
											size="sm"
											icon="x"
											text=""
											aria="Cancel edit"
											actions={{ click: "cancel-edit" }}
											title="Cancel edit (Esc)"
										/>
									</row>
								</Show>
							)}
						</For>
					</col>
				</Show>

				<row key="actions" role="omp.actions" align="center" gap="xs" wrap>
					<button
						key="toggle-all"
						role="omp.btn"
						size="sm"
						disabled={() => (state().items.length === 0 ? "No predictions" : false)}
						text={() => {
							const s = state();
							const all = s.selected.length > 0 && s.selected.every(Boolean);
							return all ? "Clear all" : `Select all (${s.items.length})`;
						}}
						actions={{ click: "toggle-all" }}
						title="Select or clear all (a)"
					/>
					<button
						key="copy-all"
						role="omp.btn"
						size="sm"
						icon="clipboard"
						disabled={() => (state().items.length === 0 ? "No predictions" : false)}
						text="Copy all"
						actions={{ click: "copy-all" }}
						title="Copy all suggestions to clipboard (C)"
					/>
					<button
						key="copy-selected"
						role="omp.btn"
						size="sm"
						icon="clipboard"
						disabled={() => (state().items.length === 0 ? "No predictions" : false)}
						text={() => {
							const count = state().selected.filter(Boolean).length;
							return count > 0 ? `Copy selected (${count})` : "Copy focused";
						}}
						actions={{ click: "copy-selected" }}
						title="Copy selected suggestions (or focused row) to clipboard (y)"
					/>
					{onRefresh ? (
						<button
							key="refresh-btn"
							role="omp.btn"
							size="sm"
							disabled={() => (loading() ? "Refreshing…" : false)}
							text={() => (loading() ? "Refreshing…" : "↻ Refresh")}
							actions={{ click: "refresh" }}
							title="Regenerate predictions (r)"
						/>
					) : null}
					<button
						key="deep-btn"
						role="omp.btn"
						size="sm"
						disabled={() => (state().items.length === 0 ? "No predictions" : false)}
						text="⚡ /deep"
						actions={{ click: "insert-deep" }}
						title="Insert selected (or focused) wrapped in /deep (d)"
					/>
					{showReuse ? (
						<button
							key="reuse-btn"
							role="omp.btn"
							size="sm"
							text="♻ /reuse"
							actions={{ click: "insert-reuse" }}
							title="Harvest remaining value from warm context with no new reads (u)"
						/>
					) : null}
					<spacer grow={1} />
					<button
						key="cancel"
						role="omp.btn"
						size="sm"
						text="Cancel"
						actions={{ click: "cancel" }}
						title="Close (Esc)"
					/>
					<button
						key="insert"
						role="omp.btn"
						size="sm"
						icon="check"
						on={true}
						disabled={() => (state().items.length === 0 ? "No predictions" : false)}
						text={() => {
							const count = state().selected.filter(Boolean).length;
							return count > 0 ? `Insert (${count})` : "Insert";
						}}
						actions={{ click: "insert" }}
						title="Insert selected (or focused) into composer (Enter)"
					/>
				</row>
			</col>
		);
	});
}
