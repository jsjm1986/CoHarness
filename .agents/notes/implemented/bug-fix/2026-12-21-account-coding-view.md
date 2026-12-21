# Agent Note: Save coding view visibility on the signed-in account

Status: implemented

English | [中文](2026-12-21-account-coding-view.zh.md)

## Problem

The Host marks `ui-settings` as account-owned and exposes it read-only in a project. A switch bound only to the Host stays disabled when the current computer omits the namespace or refuses writes, even when the user can edit other account preferences.

## Decision

*Show coding view* reads its value and write permission from the same source. The [account preference endpoint](../../../../gateway/README.md) accepts `ui-settings.enabled` for the authenticated account. A standalone Host or a Gateway whose valid response omits this namespace retains Host storage and its existing permissions. A failed account read grants no Host write access.

The [database migration](../../../../gateway/deploy/postgres/migrations/162_account_coding_view.sql) tracks the import separately from font settings. This preserves an explicit `false` on accounts that already imported fonts. Reset removes the override without importing the old choice again.

The verification inventory already owns migration 161. Both upgrade and rollback packages recognize the same 162 sequence. Rebuilding an older backup leaves the two coding preference fields unset. Rebuilding a 162 backup keeps both the override and the import marker. A package that assigns another checksum to either migration fails validation.

## Alternatives considered

**Allow the project Host to save the preference.** A shared setting would change the display for other members and require project write access.

**Store the choice in the browser.** Another computer would lose the choice and a second account using the same browser could inherit it.

## Consequences

An explicit 404 or 501 makes the cached account value unavailable for writes. After a revision conflict the client retries only if the refresh succeeds and the account still supplies the field. A change of storage during a write cannot establish that the new source saved the requested value, so the switch reports the interruption.

The trajectory and changed-file diffs follow the account across computers. The [project Host](2026-12-15-new-session-preset-visibility.md) remains read-only for this field. The [Agent preset picker](2026-12-16-independent-preset-picker.md) keeps its own policy. A deployment needs both the updated browser and Gateway to save the choice in read-only projects.
