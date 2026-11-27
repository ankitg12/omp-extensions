# composer-prediction-multi

OMP 19.2.1+ extension that adds:
1. **Native `ask`-style checkboxes (`Space` to toggle, `Select all (N)`, `Enter` to insert)** over OMP composer prediction alternatives, combining selected prompts into a numbered list.
2. **Resume, compaction & tree continuity** — restores saved predictions across `omp --resume`, `/resume`, `/compact`, `/shake`, auto-compaction, and `/tree`, and feeds the latest compaction summary into fast-model predictions so suggestions stay sharp right after compaction.
3. **Flexible prediction model (`/pm`)** — choose `"native"` (active session model via `ctx.runEphemeralTurn` with prompt-cache hits and configurable timeout), any fast/low-cost model in your registry over a compact recent-turn tail, or `"off"` for OMP's built-in predictor.

## Keys & Commands
- **`Tab` twice** (or single **`Tab`** on an empty composer when the suggestions widget is shown): opens the native `ask` checkbox dialog (`Space` to toggle, `Select all (N)` at top, `Enter` to insert without auto-sending).
- **`Alt+S`** / **`/pp`**: opens the same checkbox dialog anytime.
- **`Alt+E`** / **`/pa`**: inserts all current suggestions as a numbered list into the composer.
- **`Esc`**: dismisses the suggestions widget.
- **`/pm [native|model|off|test]`**: interactively pick (or set by name) `"native"` (active session model with prompt-cache hits), any fast model, `/pm off` to use OMP's built-in predictions, or `/pm test` to run a live diagnostic check.

### Optional config (`$XDG_CONFIG_HOME/omp/composer-prediction-multi.json`)

Defaults to `~/.config/omp/composer-prediction-multi.json` (`OMP_PREDICTION_MODEL` overrides `model`). All fields are optional:

```json
{
  "model": "native",
  "reasoningEffort": "none",
  "maxOutputTokens": 512,
  "maxTailMessages": 6,
  "maxTailChars": 6000,
  "maxMsgChars": 1500,
  "maxCompactionSummaryChars": 2500,
  "requestTimeoutMs": 30000,
  "maxRetries": 1
}
```

When `"model": "native"` is configured, set `composer.predictions: false` in `~/.omp/agent/config.yml` to avoid duplicate built-in ghost predictions. Native mode runs `ctx.runEphemeralTurn` with `minimizeEffort: true` and without `maxTokens` or `tools: false` so provider prompt caches hit on the session prefix.

A quiet status-bar indicator (`💡 predicting…`, `💡 retrying…`, `💡 N (Alt+S)`, or `💡 retry (Alt+S)`) stays visible even after dismissing the widget with `Esc`, and transient timeouts/5xx responses retry automatically once (`maxRetries`).

Diagnostics (status, latency, errors — no secrets) are written to `$XDG_STATE_HOME/omp/composer-prediction-multi.log` (default `~/.local/state/omp/composer-prediction-multi.log`).

When using OMP's built-in predictions, set `composer.predictions: true` and `composer.predictionAlternatives: true` in `~/.omp/agent/config.yml`. When using `/pm <fast-model>`, you may disable `composer.predictions: false` in `config.yml` to avoid duplicate calls.
