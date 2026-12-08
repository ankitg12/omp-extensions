/** @jsxImportSource @oh-my-pi/pi-tui */
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { Show, signal, type KeyEvent, type UiNode } from "@oh-my-pi/pi-tui";
import { copyToClipboard } from "./clipboard";
import {
	applyTextEdit,
	commitPickerEdit,
	createPickerState,
	formatCombinedPrompts,
	getSelectedPickerItems,
	isItemEdited,
	toggleAllPickerItems,
	togglePickerIndex,
	type EditableLine,
} from "./helpers";

export interface PickerOutcome {
	readonly picked: string[];
	readonly allItems: string[];
}

export async function openPredictionPicker(
	ctx: ExtensionContext,
	choices: readonly string[],
	abortSignal?: AbortSignal,
): Promise<PickerOutcome | undefined> {
	if (typeof ctx.ui.custom !== "function") return undefined;

	return ctx.ui.custom<PickerOutcome | undefined>((ui, _theme, keybindings, done) => {
		const state = signal(createPickerState(choices));
		const editingIdx = signal<number | undefined>(undefined);
		const editLine = signal<EditableLine>({ text: "", cursor: 0 });
		const notice = signal<string>("");
		let rootNode: UiNode | null = null;
		let noticeTimer: NodeJS.Timeout | undefined;

		const showNotice = (msg: string, level: "info" | "warning" = "info") => {
			notice.set(msg);
			clearTimeout(noticeTimer);
			noticeTimer = setTimeout(() => notice.set(""), 2500);
			if (level === "warning") ctx.ui.notify(msg, "warning");
		};

		const cleanup = () => {
			clearTimeout(noticeTimer);
			if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
		};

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

		const startEdit = (idx: number) => {
			const s = state();
			if (idx < 0 || idx >= s.items.length) return;
			const current = s.items[idx] ?? "";
			state.set({ ...s, cursor: idx });
			editLine.set({ text: current, cursor: current.length });
			editingIdx.set(idx);
		};

		const saveEdit = (idx: number) => {
			const updated = commitPickerEdit(state(), idx, editLine().text);
			state.set(updated);
			editingIdx.set(undefined);
			focusRoot();
			showNotice(`Updated suggestion #${idx + 1}`);
		};

		const cancelEdit = () => {
			editingIdx.set(undefined);
			focusRoot();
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

		const submit = () => {
			const s = state();
			const picked = getSelectedPickerItems(s, true);
			if (picked.length === 0) {
				finish(undefined);
				return;
			}
			finish({ picked, allItems: [...s.items] });
		};

		const handleAction = (act: string) => {
			if (act === "cancel") {
				finish(undefined);
				return;
			}
			if (act === "insert") {
				submit();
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
			if (act === "cancel-edit") {
				cancelEdit();
				return;
			}
			if (act.startsWith("toggle:")) {
				const idx = Number.parseInt(act.slice("toggle:".length), 10);
				if (Number.isInteger(idx)) state.set(togglePickerIndex(state(), idx));
				return;
			}
			if (act.startsWith("edit:")) {
				const idx = Number.parseInt(act.slice("edit:".length), 10);
				if (Number.isInteger(idx)) startEdit(idx);
				return;
			}
			if (act.startsWith("save-edit:")) {
				const idx = Number.parseInt(act.slice("save-edit:".length), 10);
				if (Number.isInteger(idx)) saveEdit(idx);
				return;
			}
			if (act.startsWith("copy:")) {
				const idx = Number.parseInt(act.slice("copy:".length), 10);
				const item = state().items[idx];
				if (item) copyItems([item], `suggestion #${idx + 1}`);
			}
		};

		const handleKey = (key: KeyEvent): boolean => {
			if (editingIdx() !== undefined) return false;
			if (key.kind === "release") return false;

			const s = state();
			const count = s.items.length;
			if (key.id === "escape" || keybindings.matches(key, "app.interrupt")) {
				finish(undefined);
				return true;
			}
			if (key.id === "enter") {
				submit();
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
						spans={() =>
							notice()
								? [{ s: "success", t: notice() }]
								: [{ s: "muted", t: "Space toggle · e edit · c copy · a all · C copy all · Enter insert · Esc close" }]
						}
					/>
				</row>

				<col key="items" gap="xs">
					{choices.map((_, idx) => (
						<Show
							key={`item-slot-${idx}`}
							when={() => editingIdx() === idx}
							fallback={
								<row key={`row-${idx}`} align="center" gap="xs">
									<button
										key={`chk-${idx}`}
										role="omp.ask.pill"
										size="sm"
										on={() => (state().selected[idx] ? true : undefined)}
										icon={() => (state().selected[idx] ? "check" : undefined)}
										text={() => (state().selected[idx] ? "" : `${idx + 1}`)}
										aria={`Toggle suggestion ${idx + 1}`}
										actions={{ click: `toggle:${idx}` }}
										title="Toggle selection (Space)"
									/>
									<text
										key={`txt-${idx}`}
										grow={1}
										wrap="word"
										actions={{ click: `toggle:${idx}` }}
										spans={() => {
											const s = state();
											const active = s.cursor === idx;
											const picked = s.selected[idx];
											const edited = isItemEdited(s, idx);
											const out: Array<{ t: string; s?: string }> = [];
											if (active) out.push({ t: "› ", s: "accent" });
											out.push({
												t: s.items[idx] ?? "",
												s: picked ? "bold" : active ? "accent" : undefined,
											});
											if (edited) out.push({ t: " (edited)", s: "muted" });
											return out;
										}}
									/>
									<button
										key={`edit-btn-${idx}`}
										role="omp.btn"
										size="sm"
										icon="pen"
										text=""
										aria={`Edit suggestion ${idx + 1}`}
										actions={{ click: `edit:${idx}` }}
										title="Edit suggestion (e)"
									/>
									<button
										key={`copy-btn-${idx}`}
										role="omp.btn"
										size="sm"
										icon="clipboard"
										text=""
										aria={`Copy suggestion ${idx + 1}`}
										actions={{ click: `copy:${idx}` }}
										title="Copy suggestion (c)"
									/>
								</row>
							}
						>
							<row key={`edit-row-${idx}`} align="center" gap="xs">
								<input
									key={`edit-input-${idx}`}
									prompt={`${idx + 1}. `}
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
											saveEdit(idx);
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
									key={`save-${idx}`}
									role="omp.btn"
									size="sm"
									icon="check"
									text="Save"
									actions={{ click: `save-edit:${idx}` }}
									title="Save edit (Enter)"
								/>
								<button
									key={`cancel-edit-${idx}`}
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
					))}
				</col>

				<row key="actions" role="omp.actions" align="center" gap="xs" wrap>
					<button
						key="toggle-all"
						role="omp.btn"
						size="sm"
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
						text="Copy all"
						actions={{ click: "copy-all" }}
						title="Copy all suggestions to clipboard (C)"
					/>
					<button
						key="copy-selected"
						role="omp.btn"
						size="sm"
						icon="clipboard"
						text={() => {
							const count = state().selected.filter(Boolean).length;
							return count > 0 ? `Copy selected (${count})` : "Copy focused";
						}}
						actions={{ click: "copy-selected" }}
						title="Copy selected suggestions (or focused row) to clipboard (y)"
					/>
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
