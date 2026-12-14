# Upstream sync and upgrade records

English | [中文](README.zh.md)

One home for every upstream-alignment artifact, organized by what the file is. Each upgrade produces a set of files across these folders, named `<TYPE>-dsh-<version-or-tag>` so a full set for one release stays findable by prefix and version.

| Folder | Contents |
| --- | --- |
| `plans/` | `UPGRADE-PLAN-dsh-*.md` — human-readable upgrade plan, per-item status, and the decision trail for one sync. |
| `manifests/` | `UPGRADE-MANIFEST-dsh-*.json` — machine-readable decision inventory: upstream/base/implementation commits, per-item status, verification results, backup hashes, production health ids. |
| `alignment/` | `UPSTREAM-ALIGNMENT-MATRIX-dsh-*.json`, `UPSTREAM-ALIGNMENT-PERFORMANCE-dsh-*.json`, `UPSTREAM-AUDIT-dsh-*.md` — per-item alignment evidence, performance comparison, and audit reports. |

Rules:

- Add new records under the matching folder with the existing `<TYPE>-dsh-<version>` naming; do not invent a new top-level prefix.
- Links between folders use repository-relative paths (`upgrades/plans/…`) so they survive moves; cross-references inside a plan may use `../alignment/…`.
- A record that documents a shipped sync stays as the source of truth for that version; update the facts (paths, names, versions) when the code moves, never rewrite the decision.
- The active matrix must match [the sovereignty manifest](../scripts/upstream-sync.json) for carried packages. Source presence does not imply completed business or deployment acceptance; keep those evidence states explicit.
- The active commit inventory must match the matrix's interval and complete Git history. Fetch the endpoint ancestry before generation; when the manifest already names the target, pass the matrix's baseline commit through `--from`. `verify-upgrade-records` rejects missing, truncated or stale current inventories.
- Keep historical inventories unchanged. Corrections under `alignment/` record the original SHA-256 digest and the missing and extra commit ids so the corrected membership can be reconstructed without changing earlier evidence.

The `native` row in the [v0.1.5-alpha.1 matrix](alignment/UPSTREAM-ALIGNMENT-MATRIX-dsh-v0.1.5-alpha.1.json) uses `retain/adapt`. The [upgrade plan](plans/UPGRADE-PLAN-dsh-v0.1.5-alpha.1.md) keeps the existing Landlock package and calls for a separate assessment of upstream `flock` support. The label leaves adoption open.
