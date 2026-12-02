#!/bin/sh
# The API check of `verwalter check` (verwalter.toml). Prints the kind of change, `major` or
# `minor`, between the base of the PR and the working tree. The report goes to stderr.
set -e
base=$(git merge-base "origin/${GITHUB_BASE_REF:-main}" HEAD)
tmp=$(mktemp -d)
{
  git worktree add --detach "$tmp/base" "$base"
  # A base from before break-check has no config yet.
  [ -f "$tmp/base/break-check.config.json" ] || cp break-check.config.json "$tmp/base"
  (cd "$tmp/base" && pnpm install --frozen-lockfile && pnpm build && npx -y @clerk/break-check@0.6.0 snapshot --output "$tmp/baseline")
  pnpm install --frozen-lockfile
  pnpm build
  npx -y @clerk/break-check@0.6.0 detect --baseline "$tmp/baseline" --json-output "$tmp/report.json"
  git worktree remove --force "$tmp/base"
} 1>&2
node -p "JSON.parse(fs.readFileSync('$tmp/report.json', 'utf8')).packages.map((p) => p.recommendedVersionBump).find((b) => b === 'major' || b === 'minor') ?? ''"
