# @ankitg12/cache-miss-router

Prompt-cache miss diagnostics and read-only telemetry for [Oh-My-Pi](https://github.com/can1357/oh-my-pi), with no extra model requests.

Version 0.2.0 introduces passive, privacy-safe prompt-cache miss diagnostics (`src/diagnostics.ts`), configured as the primary extension in `omp.extensions`. The legacy predictive model router (`src/index.ts`) remains available but unenabled by default.

---

## 1. Passive Diagnostics Architecture (`src/diagnostics.ts`)

### Zero-Mutation Guarantee
- **Read-Only / Passive:** Does not return replacement payloads from `before_provider_request`, never modifies wire requests, registers no LLM tools, sends no synthetic messages, switches no models, and makes no network calls.
- **Loading Configuration:** Configured by installing the package (`omp extension install`) or adding the extension path to user configuration (`settings.json` / `config.yml` under `extensions:` array or `--extension` CLI flag). The package manifest declares `omp.extensions: ['./src/diagnostics.ts']` as the default entrypoint when loaded.

### Ephemeral Keyed HMAC-SHA256 Fingerprinting
To detect mutations that invalidate provider prompt caches without violating privacy:
- Generates an **ephemeral 256-bit random secret** in memory upon initialization, renewed per session lifecycle (`session_start`, `session_switch`). The secret is never logged, persisted, or exposed outside the process.
- Calculates keyed HMAC-SHA256 fingerprints across 5 critical dimensions:
  1. **System / Instructions:** Canonicalized system prompt blocks, developer messages, or instruction strings.
  2. **Ordered Tools:** Canonicalized tool schemas, strictly preserving array order (detects schema changes and tool reordering).
  3. **Ordered Message Prefixes:** Per-message HMAC digests avoiding naive whole-history equality. Appending new messages to a turn is strictly classified as `append_only` (cache-friendly), while mutations or deletions in the shared prefix are flagged as `history_rewrite` or `history_removal`. Histories exceeding 512 messages are bounded and marked opaque.
  4. **Cache Identity:** Explicit prompt cache keys or ephemeral cache-control markers.
  5. **Model & Controls Remainder:** Hashes all non-history, non-tool remainder parameters (e.g., `model`, `reasoning` object, `reasoning_effort`, `prompt_cache_retention`, `previous_response_id`, temperature, service tier), with depth, byte, and cycle guards.
- **Privacy Assurance:** Raw user prompts, tool names, headers, URLs, model names, and arbitrary strings are discarded immediately after hashing. Disk records contain only fixed labels, HMAC digests, numeric token counts, and safe status codes.

### Cold Transition Criteria (OMP 18.1.13 Mirror)
A cache cold miss is identified only when an active, warm session suddenly goes cold:
- `previous cacheRead >= 2048`
- `current cacheRead == 0`
- `current cacheWrite > 0`
- `current cacheWrite + input >= 2048`

This strict rule eliminates:
- **No Initial Miss:** Session startup or cache warmup (`previous cacheRead < 2048` or `undefined`) is not treated as a miss.
- **No Consecutive Repeat:** Once cold, subsequent cold requests do not generate repeated warnings until cache warms up again.
- **No Partial-Hit Spam:** Partial cache reuse (`cacheRead > 0`) is logged as partial hit, not cold transition.
- **Synthetic Turn Resilience:** Non-assistant messages (`toolResult`, `user`) and synthetic assistant turns with all-zero tokens do not clear pending requests or erase the warm baseline.

### Conservative Association & Inferred Cause Notifications
- **Association:** Tracks request and response observations per assistant turn. If a turn involves multiple requests (retries, parallel side calls) or missing response metadata, association is marked `uncertain` and will not become a comparison baseline. Aborted turns clear pending requests on `turn_end`.
- **In-Session Notifications (`ctx.ui.notify`):** Emits a warning notification on cold transition:
  - `[INFERENCE] possible cause: system prompt modified`
  - `[INFERENCE] possible cause: tool definitions changed or reordered`
  - `[INFERENCE] possible cause: conversation history rewritten`
  - `[INFERENCE] possible cause: conversation history truncated or pruned`
  - `[INFERENCE] possible cause: context compaction boundary reset prefix`
  - `[INFERENCE] possible cause: history shake maintenance rewrote context (trigger: <reason>)`
  - `[INFERENCE] possible cause: prompt cache key or marker changed`
  - `[INFERENCE] possible cause: model, reasoning, or request controls changed`
  - `[INFERENCE] possible cause: uncertain (multiple requests, retry, opaque payload, or ambiguous association in turn)`
  - `[INFERENCE] possible cause: unresolved (prefix unchanged; possible provider TTL expiry or server-side eviction; never assert eviction)`
  *Notice:* Eviction is never asserted as fact; if the prefix is intact, cause remains `unresolved`.

### Session Boundary Handling
- **Compaction & Shake (`auto_compaction_start`, `auto_compaction_end`, `session_compact`):** Records observed maintenance without resetting the warm baseline. A successful shake has `result: undefined`, `aborted: false`, and `skipped: false` in OMP 18.1.13. Started, skipped, aborted, and failed actions are not reported as successful rewrites; reported cache causes remain inferences.
- **New Sessions (`session_start`, `session_switch`, `session_branch`, `session_tree`):** Resets baseline comparisons and renews ephemeral HMAC secret.

### Bounded Disk Logging
- Logs telemetry to process-specific file `cache-diagnostics-<pid>.jsonl` under `~/.omp/logs/cache-diagnostics/` (or `OMP_CACHE_DIAGNOSTICS_DIR`, or `<PI_CODING_AGENT_DIR>/diagnostics/cache-diagnostics/`).
- **Per-Process Scope & Limits:** Enforces both record limits (rotates/prunes oldest records beyond 500 lines) and byte bounds (max 256KB per file).
- Serializes asynchronous disk writes.
- Catches logging errors and emits a fixed non-fatal warning (`Cache diagnostics logger write failure (disk I/O error)`) at most once, never exposing raw filesystem error text.

---

## 2. Slash Commands

- `/cache-diagnostics` — Displays session telemetry:
  - Active log file path
  - Total requests and completed assistant turns
  - Counts of warm hits, partial hits, and cold transitions
  - Breakdown of inferred causes
  - Read-only boundary warning
- `/cache-miss-router` — (Legacy) Router telemetry and agreement metrics when `src/index.ts` is explicitly loaded.

---

## 3. Design Limitations & Upstream Boundary

1. **Pre-Wire Visibility Only:** Extensions observe payloads in `before_provider_request` before transport. Downstream mutations in provider shims (e.g., reasoning effort fallback in OpenAI Response transport) occur after `before_provider_request`.
2. **Internal Provider Retries:** Provider-level retry loops (such as Anthropic 429/529 backoff or fallback iterations) do not re-emit `before_provider_request` with distinct request IDs. Turns with multiple calls are conservatively marked `uncertain`.
3. **Server-Side Eviction:** Provider-side TTL expiration (which varies by provider, tier, and model configuration) and remote server cache capacity evictions occur entirely on provider infrastructure. When local prefix hashes match, the extension reports `unresolved` rather than guessing eviction.
4. **Multiple In-Turn Requests:** Turns involving multiple requests before turn completion (such as retries or side calls) make 1:1 attribution ambiguous; conservative association marks these `uncertain` rather than guessing causality.

## 4. Validation and opt-in use

From this package directory, run:

```sh
bun test
bun tools/verify-load.ts
```

The load check starts the installed `omp` in RPC mode with only this explicit extension, no saved session, and tools/skills/rules/title generation disabled. It uses `get_available_commands`, invokes the local `/cache-diagnostics` command, and checks `agentInvoked: false`; it sends no LLM request and changes no global configuration. `OMP_BIN` can select a different executable. A bounded failure trace reports RPC frame shapes rather than conversation payloads.

To opt in for one real session from this directory:

```sh
omp --extension ./src/diagnostics.ts
```

Permanent loading is a separate choice: add this entry point to OMP's `extensions:` configuration. No automatic installation is performed by the tests. Legacy routing remains disabled unless `src/index.ts` is explicitly loaded.

Logs are bounded **per process file**, not across all past processes; remove old `cache-diagnostics-*.jsonl` files when no longer useful. HMAC secrets are per session, so hashes are deliberately not comparable across sessions. Internal retries without distinct hook emissions remain outside reliable attribution.
