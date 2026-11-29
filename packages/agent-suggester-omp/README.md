# agent-suggester-omp

Guidance and coaching nudge extension for [Oh My Pi (OMP)](https://github.com/can1357/oh-my-pi).

## Trigger modes

- **`trigger: "turn"`** (recommended, zero steering cost): injects a custom message via `before_agent_start` right before the LLM processes the user's turn. Does not mutate `systemPrompt` (prompt-cache safe), adds zero extra LLM turns, and renders distinctly in the UI (`│ [agent-suggester → agent]` dimmed block) so you always see verbatim what was sent to the agent. Skips automated retro (`<!-- session:`) and `NBW #` prompts.
- **`trigger: "timer"`** (legacy default): fires on a periodic timer (`intervalMs`, optional `clockAlign`) using `deliverAs: "steer"`.

## Configuration (`~/.omp/agent/agent-suggester.json`)

| Field | Type | Default | Description |
| --- | --- | --- | --- |
| `trigger` | `"timer"` \| `"turn"` | `"timer"` | `"turn"` injects via `before_agent_start` (`{ message }`) with zero extra turns; `"timer"` uses periodic steers. |
| `everyNTurns` | positive integer | `1` | For `trigger: "turn"`, injects on turn 1 and every Nth turn thereafter. |
| `display` | boolean | `true` | For `trigger: "turn"`, controls whether the injected custom message is shown in the chat UI (`│ [agent-suggester → agent]`). |
| `picker` | `"random"` \| `"rotate"` \| `"all"` | `"random"` | `"all"` formats all `items` as a bullet list; `"rotate"` round-robins per session; `"random"` picks one. |
| `wrapWith` | string | mode default | Template containing `{item}`. Defaults to `"As you work on this, keep in mind:\n{item}"` in `"turn"` mode. |
| `items` | string[] | required | Inline guidance strings or `~/path` Markdown files (YAML frontmatter stripped). |
| `agents` | string[] | `["main"]` | Agent kinds (`ctx.agent.kind`) where the extension activates; subagents stay quiet by default. |
| `intervalMs` | number | `600000` | Timer interval in ms (`trigger: "timer"` only). |
| `clockAlign` | boolean | `false` | Align timer to wall-clock boundaries (`trigger: "timer"` only). |
| `skipIfIdle` | boolean | `true` | Skip timer fire when no tool calls occurred in segment (`trigger: "timer"` only). |
| `debug` | boolean | `false` | Verbose logging to `~/.omp/agent/agent-suggester.log`. |

## Commands

- `/suggester-pause` — pause suggestions for the current session
- `/suggester-resume` — resume suggestions
- `/suggester-now` — immediately send one suggestion steer
