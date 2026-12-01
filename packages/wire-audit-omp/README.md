# wire-audit-omp

Generic visibility layer for Oh My Pi (OMP). Surfaces hidden prompts and synthetic wire injections sent to the LLM **on the current turn** (strictly after the last assistant reply; never replays old session history on resume and ignores background ephemeral side-channel calls). Rendered as compact dimmed transcript lines (`excludeFromContext: true`, zero extra LLM tokens) drawn when the turn settles per OMP's `excludeFromContext` lifecycle. Press **Ctrl+O** on any `[wire-audit → llm]` line to expand the full verbatim payload.

## What it catches

1. **OMP core synthetic XML blocks** (`<system-notice>`, `<system-reminder>`, `<system-interrupt>`, `<system-instruction>`):
   - `.` → `<system-notice>Continue. MUST resume most recent intent...</system-notice>`
   - TTSR rule violations (`<system-reminder reason="rule_violation" rule="...">`)
   - Eval runtime snapshots, date/cwd reminders, interjection notices, tool inventory changes
2. **Hidden extension messages**: any `role: "custom"` message with `display: false`.
3. **`tool_result` `additionalContext`**: passive nudges injected by middleware extensions (for example `session-governor-omp` `error-loop`).
4. **Mid-session `systemPrompt` mutations**: diffs the final provider payload (`system`, `systemInstruction`, `instructions`, or `system`/`developer` messages) across turns.

## Installation

Register `wire-audit-omp` **last** in `extensions:` in `~/.omp/agent/config.yml` so its `context`, `tool_result`, and `before_provider_request` hooks run after all other extensions:

```yaml
extensions:
  # ...other extensions...
  - /path/to/omp-extensions-pub/packages/wire-audit-omp
```

## Command

- `/wire-audit` — show active state and count of surfaced hidden blocks this session
- `/wire-audit last` — print the last captured hidden payload(s) verbatim
- `/wire-audit off` / `/wire-audit on` — pause or resume auditing for the current session
