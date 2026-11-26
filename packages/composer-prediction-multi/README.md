# composer-prediction-multi

OMP 19.2.1+ extension that adds:
1. **Native `ask`-style checkboxes (`Space` to toggle, `Select all (N)`, `Enter` to insert)** over OMP composer prediction alternatives, combining selected prompts into a numbered list.
2. **Resume, compaction & tree continuity** — restores saved predictions across `omp --resume`, `/resume`, `/compact`, `/shake`, auto-compaction, and `/tree`, and feeds the latest compaction summary into fast-model predictions so suggestions stay sharp right after compaction.
3. **Optional fast prediction model (`/pm`)** — route background next-prompt predictions to any fast/low-cost model in your registry over a compact recent-turn tail, avoiding 15s reasoning-model timeouts and lowering cost.

## Keys & Commands
- **`Tab` twice** (or single **`Tab`** on an empty composer when the suggestions widget is shown): opens the native `ask` checkbox dialog (`Space` to toggle, `Select all (N)` at top, `Enter` to insert without auto-sending).
- **`Alt+S`** / **`/pp`**: opens the same checkbox dialog anytime.
- **`Alt+E`** / **`/pa`**: inserts all current suggestions as a numbered list into the composer.
- **`Esc`**: dismisses the suggestions widget.
- **`/pm [model|off]`**: interactively pick (or set by name) an optional fast model for predictions (persisted in `$XDG_CONFIG_HOME/omp/composer-prediction-multi.json`, defaulting to `~/.config/omp/composer-prediction-multi.json`, or overridden via `OMP_PREDICTION_MODEL`), or `/pm off` to use OMP's built-in predictions.

When using OMP's built-in predictions, set `composer.predictions: true` and `composer.predictionAlternatives: true` in `~/.omp/agent/config.yml`. When using `/pm <fast-model>`, you may disable `composer.predictions: false` in `config.yml` to avoid duplicate calls.
