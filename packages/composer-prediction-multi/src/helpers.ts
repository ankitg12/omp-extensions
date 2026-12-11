const SKIP_REPLY = "NO_PREDICTION";
const MAX_PREDICTION_LENGTH = 500;
const MAX_PREDICTION_CHOICES = 4;
const LIST_MARKER = /^\s*(?:[-*•]|\d{1,2}[.)])\s+/;
const WRAPPING_QUOTES = /^(?:"([^"]*)"|'([^']*)'|`([^`]*)`)$/;
const NON_WORD = /[^\p{L}\p{N}]+/gu;

export const WIDGET_KEY = "composer-prediction-multi-suggestions";
export const CUSTOM_ENTRY_TYPE = "composer-prediction-multi";

export interface SessionEntryLike {
	readonly type?: string;
	readonly id?: string;
	readonly purpose?: string;
	readonly stopReason?: string;
	readonly customType?: string;
	readonly summary?: string;
	readonly data?: { readonly choices?: readonly string[]; readonly model?: string };
	readonly completion?: { readonly reply?: string };
	readonly message?: { readonly role?: string; readonly content?: unknown };
}

export interface PredictionSet {
	readonly choices: string[];
	readonly sourceModel?: string;
}

/** Normalize a single prediction line, returning undefined if unusable or skipped. */
export function parseSinglePrediction(raw: string): string | undefined {
	let text = raw.replace(/\s+/g, " ").trim();
	const quoted = WRAPPING_QUOTES.exec(text);
	if (quoted) text = (quoted[1] ?? quoted[2] ?? quoted[3] ?? "").trim();
	if (!text || text.includes(SKIP_REPLY) || text.length > MAX_PREDICTION_LENGTH) return undefined;
	return text;
}

/** Parse a composer-prediction reply into up to 4 distinct choices (matching OMP's own parser). */
export function parsePredictionChoices(reply: string, max = MAX_PREDICTION_CHOICES): string[] {
	const lines = reply
		.split(/\r?\n/)
		.map(raw => raw.replace(LIST_MARKER, ""))
		.filter(line => line.trim());
	const choices: string[] = [];
	const seen = new Set<string>();
	for (const [i, line] of lines.entries()) {
		if (choices.length === max) break;
		if (choices.length === 0 && line.includes(SKIP_REPLY)) return [];
		const text = parseSinglePrediction(line);
		if (!text) continue;
		if (i === 0 && i < lines.length - 1 && text.endsWith(":")) continue;
		const key = text.toLowerCase().replace(NON_WORD, " ").trim() || text;
		if (seen.has(key)) continue;
		seen.add(key);
		choices.push(text);
	}
	return choices;
}

/**
 * Extract the latest valid predictions for the current turn from session entries
 * (supports both custom-model entries and OMP built-in model_usage entries).
 */
export function extractLatestPredictions(entries: readonly SessionEntryLike[]): PredictionSet {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!entry) continue;
		if (entry.type === "message" && entry.message?.role === "user") {
			return { choices: [] };
		}
		if (
			entry.type === "custom" &&
			entry.customType === CUSTOM_ENTRY_TYPE &&
			Array.isArray(entry.data?.choices)
		) {
			const choices = entry.data.choices.filter((c): c is string => typeof c === "string" && c.trim().length > 0);
			if (choices.length > 0) return { choices, sourceModel: entry.data.model };
		}
		if (
			entry.type === "model_usage" &&
			entry.purpose === "composer-prediction" &&
			entry.stopReason === "stop" &&
			typeof entry.completion?.reply === "string"
		) {
			const choices = parsePredictionChoices(entry.completion.reply);
			if (choices.length > 0) return { choices };
		}
	}
	return { choices: [] };
}

export function selectAllOptionLabel(count: number): string {
	return `Select all (${count})`;
}

/** Resolve checkbox dialog results, expanding the "Select all" sentinel if chosen. */
export function resolvePickedPredictions(
	choices: readonly string[],
	selectedOptions: readonly string[],
	customInput?: string,
	note?: string,
): string[] {
	const selectAllLabel = selectAllOptionLabel(choices.length);
	const picked: string[] = selectedOptions.includes(selectAllLabel)
		? [...choices]
		: selectedOptions.filter(opt => opt !== selectAllLabel);

	const appendUnique = (extra?: string): void => {
		const trimmed = extra?.trim();
		if (trimmed && !picked.includes(trimmed)) picked.push(trimmed);
	};
	appendUnique(customInput);
	appendUnique(note);
	return picked;
}

/** Format one or more selected prompts into a numbered list (single item stays plain). */
export function formatCombinedPrompts(items: readonly string[]): string {
	const cleaned = items.map(item => item.trim()).filter(Boolean);
	if (cleaned.length === 0) return "";
	if (cleaned.length === 1) return cleaned[0]!;
	return cleaned.map((item, idx) => `${idx + 1}. ${item}`).join("\n");
}

/** Merge picked predictions into the composer without losing unrelated typed draft text. */
export function mergeIntoComposer(
	currentDraft: string,
	allChoices: readonly string[],
	picked: readonly string[],
): string {
	const trimmed = currentDraft.trim();
	const combined = formatCombinedPrompts(picked);
	if (!combined) return currentDraft;
	if (!trimmed || allChoices.includes(trimmed)) return combined;
	return `${trimmed}\n\n${combined}`;
}

/** Render a compact above-editor widget showing suggestions (resumed or fast-model). */
export function renderSuggestionsWidget(
	choices: readonly string[],
	sourceModel?: string,
): string[] | undefined {
	if (choices.length === 0) return undefined;
	const via = sourceModel ? ` via ${sourceModel}` : "";
	const lines: string[] = [
		`Suggestions (${choices.length})${via}  [Tab/Alt+S checkboxes · Alt+E insert all · Esc dismiss]`,
	];
	for (let i = 0; i < choices.length; i++) {
		const singleLine = choices[i]!.replace(/\s+/g, " ");
		const preview = singleLine.length > 96 ? `${singleLine.slice(0, 95)}…` : singleLine;
		lines.push(`  ${i + 1}. ${preview}`);
	}
	return lines;
}

export interface EditableLine {
	text: string;
	cursor: number;
}

export interface TextEditLike {
	readonly from: number;
	readonly to: number;
	readonly text: string;
	readonly cursor: number;
	readonly len: number;
}

/** Apply a pi-tui TextEdit to an EditableLine, rejecting stale edits whose length disagrees. */
export function applyTextEdit(line: EditableLine, edit: TextEditLike): EditableLine | undefined {
	if (edit.len !== line.text.length) return undefined;
	const from = Math.max(0, Math.min(edit.from, line.text.length));
	const to = Math.max(from, Math.min(edit.to, line.text.length));
	const nextText = line.text.slice(0, from) + edit.text + line.text.slice(to);
	const nextCursor = Math.max(0, Math.min(edit.cursor, nextText.length));
	return { text: nextText, cursor: nextCursor };
}

export interface PickerState {
	readonly ids: readonly string[];
	readonly original: readonly string[];
	readonly items: readonly string[];
	readonly selected: readonly boolean[];
	readonly cursor: number;
}

export function createPickerState(choices: readonly string[]): PickerState {
	return {
		ids: choices.map((_, idx) => `item-${idx}`),
		original: [...choices],
		items: [...choices],
		selected: choices.map(() => false),
		cursor: 0,
	};
}

function moveEntry<T>(arr: readonly T[], from: number, to: number): T[] {
	const next = [...arr];
	const [moved] = next.splice(from, 1);
	next.splice(to, 0, moved!);
	return next;
}

export function movePickerItem(state: PickerState, fromIndex: number, toIndex: number): PickerState {
	const len = state.items.length;
	if (fromIndex < 0 || fromIndex >= len || toIndex < 0 || toIndex >= len || fromIndex === toIndex) {
		return state;
	}
	return {
		ids: moveEntry(state.ids, fromIndex, toIndex),
		original: moveEntry(state.original, fromIndex, toIndex),
		items: moveEntry(state.items, fromIndex, toIndex),
		selected: moveEntry(state.selected, fromIndex, toIndex),
		cursor: toIndex,
	};
}

export function togglePickerIndex(state: PickerState, index: number): PickerState {
	if (index < 0 || index >= state.items.length) return state;
	const selected = [...state.selected];
	selected[index] = !selected[index];
	return { ...state, selected, cursor: index };
}

export function toggleAllPickerItems(state: PickerState): PickerState {
	const allSelected = state.selected.length > 0 && state.selected.every(Boolean);
	return { ...state, selected: state.selected.map(() => !allSelected) };
}

export function commitPickerEdit(state: PickerState, index: number, nextText: string): PickerState {
	if (index < 0 || index >= state.items.length) return state;
	const trimmed = nextText.trim();
	if (!trimmed) return state;
	const items = [...state.items];
	items[index] = trimmed;
	const selected = [...state.selected];
	selected[index] = true;
	return { ...state, items, selected, cursor: index };
}

export function getSelectedPickerItems(state: PickerState, fallbackToCursor = false): string[] {
	const picked = state.items.filter((_, idx) => state.selected[idx]);
	if (picked.length > 0) return picked;
	if (fallbackToCursor && state.items[state.cursor]) return [state.items[state.cursor]!];
	return [];
}

export function isItemEdited(state: PickerState, index: number): boolean {
	return state.items[index] !== state.original[index];
}

const DEEP_PREFIX_RE = /^\/deep(?:\s|$)/i;

/** Prefix text with `/deep ` unless it already starts with `/deep`. */
export function wrapWithDeep(text: string): string {
	const trimmed = text.trim();
	if (!trimmed) return "/deep ";
	if (DEEP_PREFIX_RE.test(trimmed)) return trimmed;
	return `/deep ${trimmed}`;
}

/** Count user turns in session entries (for turn-0 `/deep` hint and warm-context `/reuse` gating). */
export function countUserTurns(entries: readonly SessionEntryLike[]): number {
	let turns = 0;
	for (const entry of entries) {
		if (entry?.type === "message" && entry.message?.role === "user") turns += 1;
	}
	return turns;
}

export function isTurnZero(entries: readonly SessionEntryLike[]): boolean {
	return countUserTurns(entries) === 0;
}

export function hasWarmContext(entries: readonly SessionEntryLike[], minTurns = 3): boolean {
	return countUserTurns(entries) >= minTurns;
}
