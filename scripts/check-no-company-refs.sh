#!/bin/bash
# pre-commit: block company references from public artifacts.
# Installed as .git/hooks/pre-commit (symlink to this file).
# Pattern scope is deliberately narrow: bare "gateway" is fine (networking
# term of art); "AMD" and company email/domains are never fine in public.

PATTERN='\bAMD\b|Advanced Micro Devices|@amd\.com|AMD Gateway'
fail=0
while IFS= read -r file; do
  [ -z "$file" ] && continue
  if git diff --cached -- "$file" | grep -n -i -E "$PATTERN" | grep -q "^+[^+].*"; then
    echo "BLOCKED: company reference in staged changes: $file" >&2
    git diff --cached -- "$file" | grep -n -i -E "$PATTERN" | grep "^+[^+]" | head -5 >&2
    fail=1
  fi
done < <(git diff --cached --name-only --diff-filter=ACM)

if [ "$fail" -ne 0 ]; then
  echo "Remove company references before committing. To bypass (never for public repos): git commit --no-verify" >&2
  exit 1
fi
exit 0
