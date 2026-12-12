/**
 * cache-miss-router — pure prediction core.
 *
 * SCOPE / HONESTY NOTE
 * --------------------
 * Nothing here "detects" a prompt-cache miss. Cache lookup, eviction and
 * shared-prefix matching are provider-side and happen after the payload
 * leaves this process. This module produces a *prediction* from local state
 * (elapsed idle time, system-prompt hash, explicit invalidation events).
 * The prediction is graded after the fact against `usage.cacheRead === 0`
 * observed on the assistant message. Treat every verdict as [INFERENCE].
 *
 * No OMP imports on purpose: this file must be unit-testable standalone.
 */

import { createHash } from "node:crypto";

/** Why we believe the next request will miss cache. */
export type MissReason =
 | "cold" // no prior request recorded for this model
 | "ttl" // idle longer than the provider's cache TTL
 | "system-prompt" // system prompt text changed since last request
 | "invalidated" // compaction/branch/tree/switch rewrote history
 | "warm"; // no miss predicted

export interface Verdict {
 miss: boolean;
 reason: MissReason;
 /** Rough 0..1 self-assessed confidence. Only used for gating/reporting. */
 confidence: number;
 /** Human-readable justification, surfaced in notify + the JSONL log. */
 detail: string;
}

/** Per-model state carried between requests. */
export interface ModelState {
 lastRequestAt: number;
 systemPromptHash: string;
 /** cacheRead tokens observed on the most recent graded message. */
 lastCacheRead: number;
 /** Set by compaction/branch/tree/switch; forces one predicted miss. */
 invalidated: boolean;
}

/**
 * Provider prompt-cache TTLs, in ms, keyed by a lowercase substring matched
 * against the model id / provider string.
 *
 * These are the *documented idle* windows, not guarantees — providers evict
 * early under pressure. Conservative values: predicting "warm" wrongly is the
 * expensive error (we skip a free switch window), predicting "miss" wrongly is
 * cheap in shadow mode but causes a needless rotation in active mode.
 */
export const DEFAULT_TTL_MS: ReadonlyArray<readonly [string, number]> = [
 ["claude", 300_000], // Anthropic: 5 min sliding
 ["anthropic", 300_000],
 ["gpt", 600_000], // OpenAI: ~5-10 min, documented as best-effort
 ["openai", 600_000],
 ["gemini", 300_000], // Google implicit caching
 ["deepseek", 300_000],
];

export function ttlForModel(
 modelId: string,
 table: ReadonlyArray<readonly [string, number]> = DEFAULT_TTL_MS,
): number {
 const id = modelId.toLowerCase();
 for (const [needle, ttl] of table) {
  if (id.includes(needle)) return ttl;
 }
 return 300_000; // safe default: the shortest common TTL
}

/** Stable hash of the system-prompt array (order-significant). */
export function hashSystemPrompt(parts: readonly string[]): string {
 const h = createHash("sha256");
 for (const part of parts) {
  h.update(part);
  h.update("\u0000"); // delimiter so ["ab"] !== ["a","b"]
 }
 return h.digest("hex").slice(0, 16);
}

/**
 * Hash the leading, stable portion of a provider wire payload.
 *
 * `holdout` trailing messages are excluded: the tail changes every turn and is
 * never part of the cached prefix, so including it would make every request
 * look like a prefix change.
 */
export function hashWirePrefix(payload: unknown, holdout = 2): string {
 const record = payload as { messages?: unknown[]; system?: unknown; tools?: unknown[] } | null;
 if (!record || typeof record !== "object") return "";
 const messages = Array.isArray(record.messages) ? record.messages : [];
 const kept = holdout > 0 ? messages.slice(0, Math.max(0, messages.length - holdout)) : messages;
 const toolNames = Array.isArray(record.tools)
  ? record.tools.map((t) => (t as { name?: string } | null)?.name ?? "?").sort()
  : [];
 const h = createHash("sha256");
 h.update(JSON.stringify(record.system ?? ""));
 h.update(JSON.stringify(toolNames));
 h.update(JSON.stringify(kept));
 return h.digest("hex").slice(0, 16);
}

/**
 * Predict whether the next request on `modelId` will miss cache.
 *
 * Deliberately uses ONLY state available at `before_agent_start`, because that
 * is the only hook where switching the model still affects the request that is
 * about to be sent. The wire prefix is NOT available there.
 */
export function predict(
 state: ModelState | undefined,
 now: number,
 systemPromptHash: string,
 ttlMs: number,
): Verdict {
 if (!state) {
  return {
   miss: true,
   reason: "cold",
   confidence: 0.95,
   detail: "no prior request recorded for this model this session",
  };
 }
 if (state.invalidated) {
  return {
   miss: true,
   reason: "invalidated",
   confidence: 0.9,
   detail: "history rewritten by compaction/branch/tree since last request",
  };
 }
 const idle = now - state.lastRequestAt;
 if (idle > ttlMs) {
  return {
   miss: true,
   reason: "ttl",
   confidence: 0.85,
   detail: `idle ${Math.round(idle / 1000)}s exceeds ~${Math.round(ttlMs / 1000)}s cache TTL`,
  };
 }
 if (state.systemPromptHash !== systemPromptHash) {
  return {
   miss: true,
   reason: "system-prompt",
   confidence: 0.9,
   detail: "system prompt changed since last request",
  };
 }
 return {
  miss: false,
  reason: "warm",
  confidence: idle < ttlMs / 2 ? 0.8 : 0.55,
  detail: `idle ${Math.round(idle / 1000)}s within TTL, prefix inputs unchanged`,
 };
}

/**
 * Pick the next model in an explicit, user-declared ring.
 *
 * The ring is ordered by the USER in config (cheapest-first is the sane
 * ordering). This module never infers pricing — per-model prices are not
 * reliably exposed to extensions, and guessing them would be exactly the kind
 * of unverified assumption that makes an automated router dangerous.
 *
 * Returns undefined when rotation is impossible or pointless.
 */
export function chooseNext(
 currentId: string,
 ring: readonly string[],
 available: readonly string[],
): string | undefined {
 const usable = ring.filter((id) => available.includes(id));
 if (usable.length < 2) return undefined;
 const idx = usable.indexOf(currentId);
 if (idx === -1) return undefined; // current model is off-ring: user chose it, leave it alone
 const next = usable[(idx + 1) % usable.length];
 return next === currentId ? undefined : next;
}

/** One graded prediction, appended to the JSONL log. */
export interface GradedRecord {
 predictedMiss: boolean;
 actualMiss: boolean;
}

export interface Accuracy {
 n: number;
 /** Of predicted misses, how many actually missed. */
 precision: number;
 /** Of actual misses, how many we predicted. */
 recall: number;
 agreement: number;
}

export function accuracy(records: readonly GradedRecord[]): Accuracy {
 const n = records.length;
 if (n === 0) return { n: 0, precision: 0, recall: 0, agreement: 0 };
 let tp = 0;
 let fp = 0;
 let fn = 0;
 let agree = 0;
 for (const r of records) {
  if (r.predictedMiss && r.actualMiss) tp++;
  else if (r.predictedMiss && !r.actualMiss) fp++;
  else if (!r.predictedMiss && r.actualMiss) fn++;
  if (r.predictedMiss === r.actualMiss) agree++;
 }
 return {
  n,
  precision: tp + fp === 0 ? 0 : tp / (tp + fp),
  recall: tp + fn === 0 ? 0 : tp / (tp + fn),
  agreement: agree / n,
 };
}
