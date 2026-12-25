# Agent Note: Human-only commit and pull-request attribution

Status: implemented

English | [中文](2026-12-25-human-only-attribution-gate.zh.md)

## Problem

AI coding assistants inject `Co-authored-by:` trailers, bot accounts, vendor `noreply@` emails, and promotional `Generated with [...]` footers into commit messages and pull-request descriptions by default. Left unchecked, these trailers pollute Git history and GitHub's contributor graph with third-party tool brands instead of the human contributors who own the changes. Because `master` uses squash merges composed from `PR_TITLE` and `PR_BODY`, any trailer or footer added to a pull-request body after CI finishes can also leak into `master`.

## Decision

Three layers enforce human-only attribution without maintaining an AI vendor name list:

1. **Tool-source silence:** `.claude/settings.json` is tracked in the repository with empty `attribution.commit` and `attribution.pr` strings, and `.gitignore` ignores `.claude/settings.local.json` for local overrides instead.
2. **Local commit hook:** `lefthook.yml` runs `scripts/verify-human-attribution.ts --commit-msg {1}` on `commit-msg`, rejecting bot or automated emails, `Co-authored-by:` trailers (unless `DSH_ALLOW_HUMAN_COAUTHOR=1` with a verified human email), and generic promotional footers before a commit is recorded.
3. **CI enforcement:** `scripts/verify-human-attribution.ts --pr` runs unconditionally in `.github/workflows/ci.yml` (`pr-scope`, gating `all checks passed`) and in `.github/workflows/pr-attribution.yml` (triggered on `opened`, `edited`, `synchronize`, `reopened`, `labeled`, and `unlabeled`). The repository branch protection on `master` sets `enforce_admins: true` and uses `PR_TITLE` plus `PR_BODY` for squash commits.

Validation relies on four structural checks instead of vendor names: GitHub API account `type === "User"` with `dependabot[bot]` as the sole allowlisted bot; rejection of `[bot]`, third-party `noreply@` (outside GitHub personal `@users.noreply.github.com` and GitHub's `web-flow` committer), and bot/agent service addresses; default prohibition of `Co-authored-by:` in commits and PR bodies unless a maintainer applies the `allow-coauthor` label and the co-author email passes the human identity check; and rejection of robot-emoji credits, linked `Generated with [...](url)` footers, Title-Case tool credits, Chinese auto-generation footers, and promotion badges outside Markdown code fences.

## Alternatives considered

**Maintain a denylist of AI tool names and domains.** Rejected: new coding agents appear continually, so any static vendor list drifts behind new tools and invites false matches on ordinary technical prose.

**Rely solely on GitHub Repository Rulesets (`commit_message_pattern`).** Rejected: GitHub restricts `commit_message_pattern` and email metadata rulesets to GitHub Enterprise plans (HTTP 422 on public repositories outside Enterprise), and rulesets cannot inspect PR titles, PR bodies, or GitHub account `type` via REST API.

**Allow arbitrary `Co-authored-by:` trailers and filter only known bot emails.** Rejected: some tools emit non-standard personal-looking domains or unlinked emails; requiring the maintainer-applied `allow-coauthor` label makes human pair-programming explicit while still rejecting automated emails.

## Consequences

Every PR commit, title, and body is verified before merge, including edits made after CI passes, while `dependabot[bot]` dependency updates continue uninterrupted. Local `commit-msg` catches accidental trailers before pushing, and contributors who pair-program with another human request the `allow-coauthor` label from a maintainer.
