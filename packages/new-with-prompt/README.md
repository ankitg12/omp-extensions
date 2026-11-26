# new-with-prompt

OMP extension that adds `/newp <prompt>` to start a fresh session and immediately send an initial prompt.

- Bare `/new` stays untouched.
- The previous session remains persisted on disk and resumable with `/resume` or `omp --resume`.
- If `newSession()` is cancelled, the prompt is restored into the editor.
