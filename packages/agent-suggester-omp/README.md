# agent-suggester-omp

Guidance and coaching nudge extension for [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi).

## Trigger modes

- **`trigger: "turn"`** (recommended, zero steering cost): injects a custom message via `before_agent_start` right before the LLM processes a new user turn. Skips mid-run steering/follow-up batches (fired between `agent_start` and `agent_end`), subagent revives, and automated retro (`<!-- session:`) / `NBW #` prompts. Persists `turnCount` and `rotationIndex` via `pi.appendEntry` and restores them from `ctx.sessionManager.getBranch()` on session reload, resume, switch, branch, or tree navigation (falling back to counting non-automated user turns on older sessions). Does not mutate `systemPrompt` (prompt-cache safe), adds zero extra LLM turns, and renders distinctly in the UI (`│ [agent-suggester → agent]` dimmed block) so you always see verbatim what was sent to the agent.
- **`trigger: "timer"`** (legacy default): fires on a periodic timer (`intervalMs`, optional `clockAlign`) using `deliverAs: "steer"`.
- **`trigger: "both"`**: enables both `turn` injection and periodic `timer` steers.

## Configuration (`~/.omp/agent/agent-suggester.yml`)

Add the `yaml-language-server` modeline at line 1 of `agent-suggester.yml` for editor autocomplete, hover docs, and validation against `agent-suggester.schema.json`:

```yaml
# yaml-language-server: $schema=./schemas/agent-suggester.schema.json
trigger: turn
everyNTurns: 3
```

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `trigger` | `"timer"` \| `"turn"` \| `"both"` | `"timer"` | `"turn"` injects via `before_agent_start` (`{ message }`) with zero extra turns; `"timer"` uses periodic steers; `"both"` enables both. |
| `everyNTurns` | non-negative integer | `1` | For `trigger: "turn"`, injects on turn 1 and every Nth turn thereafter. Set `0` to disable turn-mode injection. |
| `display` | boolean | `true` | For `trigger: "turn"`, controls whether the injected custom message is shown in the chat UI (`│ [agent-suggester → agent]`). |
| `picker` | `"random"` \| `"rotate"` \| `"all"` | `"random"` | `"all"` formats all `items` as a bullet list; `"rotate"` round-robins per session; `"random"` picks one. |
| `wrapWith` | string | mode default | Template containing `{item}`. Defaults to `"As you work on this, keep in mind:\n{item}"` in `"turn"` mode. |
| `items` | string[] | required | Inline guidance strings or `~/path` Markdown files (YAML frontmatter stripped). |
| `agents` | string[] | `["main"]` | Agent kinds (`ctx.agent.kind`) where the extension activates; subagents stay quiet by default. Set `[]` to disable across all sessions. |
| `intervalMs` | number | `600000` | Timer interval in ms (`trigger: "timer"` only). |
| `clockAlign` | boolean | `false` | Align timer to wall-clock boundaries (`trigger: "timer"` only). |
| `skipIfIdle` | boolean | `true` | Skip timer fire when no tool calls occurred in segment (`trigger: "timer"` only). |
| `debug` | boolean | `false` | Verbose logging to `~/.omp/agent/agent-suggester.log`. |

## Commands

- `/suggester-pause` — pause suggestions for the current session
- `/suggester-resume` — resume suggestions
- `/suggester-now` — immediately send one suggestion steer
