# bash-links

OMP extension that makes links in `bash` and `eval` tool output clickable inline in Tern native TSP mode (and provides a `/links` palette).

## What gets linkified

- **URLs & formatted links:** bare `https?://` URLs, Markdown `[label](url)` (including 120-byte truncated forms), and Slack `<url|label>` links.
- **OMP/Tern schemes:** `local://`, `skill://`, and `omp://` URIs.
- **Local file paths:** `~/...`, `/abs/...`, and `./rel/...` (verified to exist on disk), preserving optional `:line` and `:line:col` suffixes on `file://` hrefs.
- **GitHub references:** `owner/repo#123` → `https://github.com/owner/repo/issues/123` (GitHub redirects issues and PRs automatically).
- **Jira issue keys:** `PREFIX-123` when `PREFIX` is configured in `~/.config/bash-links/jira.json`.

## Jira configuration (`~/.config/bash-links/jira.json`)

Create an untracked local JSON file mapping uppercase project prefixes to browse base URLs:

```json
{
  "PROJ": "https://your-org.atlassian.net/browse/",
  "OPS": "https://jira.example.com/browse/"
}
```

Unknown prefixes are left as plain text.

## `:line[:col]` editor jump

Local file links keep their `:line` or `:line:col` suffix in the emitted `file://` URI (for example `file:///home/user/notes.md:14`). When paired with `tern-plugins/link-tools`, clicking a line-qualified file link opens the file at that exact line in VS Code (`code -g path:line[:col]`), or Zed when `TERN_LINE_EDITOR=zed` is set, falling back to `open` when no line is present or the editor exits non-zero.

## Raw spill primitive (`spill.ts`)

`spill.ts` exports `findRawArtifactId`, `readSpillArtifact`, and `attachRawSpillDetails` for resolving OMP's pre-truncation `local/<id>.log` spill files onto UI-only `result.details` without inflating LLM context.

## Tests

```bash
cd packages/bash-links && bun test
```
