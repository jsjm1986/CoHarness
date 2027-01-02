# Local PostgreSQL control plane

English | [中文](README.zh.md)

This directory runs the Gateway PostgreSQL control plane. It uses one PostgreSQL 17 database: ordinary columns for control data, PostgreSQL JSON for append-only conversation events, and host paths for large local files. It does not add MongoDB, Redis, object storage, or a second service tier. The Gateway entry point requires this database and never opens SQLite.

## Start locally

Use these steps only on a fresh local node. Confirm that no container or volume already uses these names and keep the backup and private directories outside source and release trees. Preserve existing credentials on an established node. Changing the mount path leaves the database password unchanged.

```bash
(
set -eu
umask 077
cd gateway/deploy/postgres
node_dir="$HOME/.config/harness-postgres"
mkdir -p "$HOME/.config" "$HOME/harness-postgres-backups"
mkdir "$node_dir" "$node_dir/private"
export HGW_POSTGRES_PASSWORD_FILE="$node_dir/private/postgres_password"
export HGW_DATABASE_URL_FILE="$node_dir/private/database-url"
openssl rand -hex 32 > "$HGW_POSTGRES_PASSWORD_FILE"
docker compose up -d --wait
printf 'postgresql://harness_owner:%s@127.0.0.1:%s/harness\n' "$(cat "$HGW_POSTGRES_PASSWORD_FILE")" "${HGW_POSTGRES_PORT:-5432}" \
  > "$HGW_DATABASE_URL_FILE"
cd ../..
npm run pg:migrate
npm run pg:check
)
```

Set `HGW_POSTGRES_PASSWORD_FILE` to the absolute path of the node’s private password file for every Compose, `pg:backup` and `pg:restore-check` invocation. Use mode `0700` for its directory and `0600` for the file. Compose rejects a missing or empty setting. Set `HGW_DATABASE_URL_FILE` separately for the Gateway. Export `HGW_POSTGRES_PORT` and `HGW_POSTGRES_BACKUP_DIR` in advance for custom settings and pass the same settings to scheduled jobs.

The image is pinned by tag and digest. PostgreSQL binds to loopback only and stores its data in the `harness_postgres_data` Docker named volume.

## Schema and conversation data

`migrations/001_initial.sql` creates one `harness` schema containing identity, projects, instances, model governance, usage, audit, and conversation tables. `002_gateway_public_ids.sql` preserves imported SQLite user/project numbers and allocates numeric public IDs while UUIDs remain internal. `003_project_collaboration.sql` adds shared project runtime ownership, root-inherited conversation visibility, participant projections, atomic approval/question claims, and project usage/quota subjects. `004_conversation_event_json.sql` changes the complete event column to PostgreSQL `json`, which preserves every valid JSON string including escaped NUL, and removes the payload expression index. `005_user_owned_projects.sql` adds project origin/owner metadata and transactional invitations, so account-created workspaces and administrator-registered directories share one control-plane model. `006_user_deletion.sql` adds the `users.deleted_at` timestamp and a partial index over active accounts for logical user deletion. `010_push_device_providers.sql` records whether each Android registration uses FCM or JPush and makes the provider part of token uniqueness. `011_model_registration_events.sql` stores non-secret personal Provider/model registration history for administrator reporting. `012_document_catalog.sql` adds organization-scoped document metadata, ownership, snapshot lineage, operation items, and history; file bytes remain in runtime-owned roots. `013_project_model_default_access.sql` adds the project-level default that lets new projects follow the available organization model catalog. `014_usage_attribution_status.sql` adds verified project actor attribution and explicit historical/price coverage states without changing billing ownership. `015_conversation_archives.sql` adds the organization-wide archive lifecycle index, personal-runtime search projection, retryable restore/trash/purge commands, and the configurable trash retention metadata. `017_document_trash_lifecycle.sql` extends document rows with recoverable trash and purge timestamps. `018_document_catalog_tenant_fks.sql` replaces document-catalog user references with organization-qualified foreign keys, adds active modified-time and trigram search indexes, and prevents an imported or extension-written UUID from another organization from satisfying an ownership or audit reference. `019_conversation_archive_file_cleanup.sql` adds a durable, leased retry ledger for local files removed after an archive purge. `020_user_preferences.sql` stores account-owned language, theme, and busy-Enter preferences with revision fencing and lazy legacy-file migration. `021_project_ui_policy.sql` adds the project theme policy. `022_project_model_providers.sql` adds project-owned Provider profiles, model catalogs, encrypted credentials, and project configuration revisions. `023_user_conversation_display_preferences.sql` adds account-owned transcript width and font-size preferences. Conversation envelopes keep queryable columns (`session_id`, `seq`, event type and time); the complete structured Harness event is stored in `conversation_events.event`, while searchable text uses its dedicated projection table. Continuous chunks remain packed by the existing Harness persistence path rather than becoming one SQL row per token.

Images, archives, generated files, and oversized tool output remain on the local filesystem. `content_files` stores user or project ownership, local path, SHA-256, byte length, and media type. The SQLite importer migrates only the Gateway control plane and never imports existing JSONL session logs. Personal runtimes retain their configured local persistence; new shared project runtimes use the authenticated Gateway `SessionPersistence` provider and store complete Session headers/events in these PostgreSQL conversation tables.

`012_document_catalog.sql` creates the document catalog. `017_document_trash_lifecycle.sql` adds recoverable trash, terminal purge and retention timestamps; `018_document_catalog_tenant_fks.sql` qualifies catalog references by organization. `075_document_incarnations.sql` keeps separate runtime incarnation and trash-action identifiers, permits retained versions beside an active replacement, and records ordered projection checkpoints bound to one root and scope. `019_conversation_archive_file_cleanup.sql` retains leased archive cleanup retries.

Migration `016_session_content_and_drafts.sql` adds transactional visible-content watermarks, scope-qualified one-hour browser-draft reservations, and the maintenance-only `empty-draft` archive record kind. Existing rows are backfilled from their event JSON; legacy event JSON containing an escaped NUL is classified conservatively without applying JSON operators to that value. The administrator maintenance preview must be reviewed before any row enters trash.

Migration `023_user_conversation_display_preferences.sql` adds nullable account-owned transcript width and font-size columns. NULL preserves the existing defaults, so the migration does not rewrite conversation events or change existing preference choices.

Migration [030](migrations/030_execution_identity.sql) stores runtime-scoped Session lineage, immutable authenticated input records, and monotonic execution actor sets. Input consumption marks only the first admission; it cannot change the input's creator, content hash, or inherited actors. Initial-inheritance hashes and receiver-message relay records make retries preserve later attribution. These records survive runtime restarts and retain historical usage attribution after account access is revoked. Include them in the same database backup as Session metadata and accounting; personal JSONL bodies remain outside PostgreSQL. They contain identifiers and hashes, not message bodies or runtime credentials.

Migration [096](migrations/096_execution_runtime_namespace.sql) includes the durable Runtime in Session and witness uniqueness and foreign keys. Independent Runtimes may retain equal original Host Session IDs. Inputs, scopes, relays and desktop confirmations inherit only the Session's recorded Runtime; unassigned historical records remain unassigned. The migration preserves existing input IDs, actor sets, hashes, timestamps and Session JSONL generations. Upgrade every Gateway sharing this database together; older writers do not understand the Runtime-qualified keys. See the [upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/runtime-usage-execution-ownership/guide.md).

Migration [160](migrations/160_resource_diagnostics.sql) adds per-cause scheduler refusal counts and timestamps transitions into uncertain occupation. Older uncertain rows keep an unknown start time. The existing registration function signature remains callable. The diagnostic overload returns the observed blocker and credit state. No age or heartbeat releases a permit.

Migration [161](migrations/161_verification_hosts.sql) adds a separate inventory for verification machines and grants for specific projects and operators. New installations start with empty tables. New machines start disabled. The database prevents a registered compute node or ordinary SSH address from being reused for verification in the same organization. Revocation notifies the assigned node without disconnecting ordinary SSH sessions.

Migration [162](migrations/162_account_coding_view.sql) adds an optional coding view override and an import timestamp to `harness.user_preferences`. The first preference transaction imports a boolean `ui-settings.enabled` from the account’s personal settings file if the account has no explicit choice. Reset restores the default of showing coding views. The timestamp prevents a later read from importing the old choice again.

Migration [163](migrations/163_account_thread_messages.sql) stores thread messaging permissions in `harness.user_preferences`. Accounts can message their own conversations in one project or personal Workspace by default. Cross-project delivery and messaging between collaborators each require a separate opt-in.

Migration [164](migrations/164_document_catalog_invalidation_scope.sql) tags `document_catalog` access invalidations with `documentCatalog: true` so active document transfers still cancel immediately while unrelated sessions, event streams, and the mutating trash/restore/move response remain intact.

Migration [165](migrations/165_session_shares.sql) adds organization share policies (`harness.session_share_policies`), time-bounded session share grants (`harness.session_shares`), and guest cookie sessions (`harness.session_share_guests`), with access invalidation triggers tagged by `shareId` or `sharePolicy: true` for immediate revocation without disrupting unrelated streams.

Migration [166](migrations/166_browser_profiles.sql) adds node-scoped persistent managed browser profiles (`harness.browser_profiles`, carrying explicit plaintext `fingerprint_config` JSONB, optional host Chrome mount metadata, and URL/DevTools policies), Runtime-scoped authorization grants (`harness.browser_profile_grants`), single-active exclusive leases (`harness.browser_profile_leases`), strict FIFO wait queues (`harness.browser_profile_queue`), and profile audit events (`harness.browser_profile_audit_events`), with access invalidation triggers tagged by `browserProfileId`.

Migration [167](migrations/167_session_share_policy_insert.sql) invalidates cached permissions on the first explicit sharing policy. Migration [168](migrations/168_shared_resource_queue.sql) orders scheduled resource requests by node and owning process generation. Migration [169](migrations/169_thread_message_policy.sql) adds account round preferences, per-user Runtime overrides, project limits and one-time review records. Existing accounts keep their opt-ins and start with three automatic rounds followed by human review.

Migration [170](migrations/170_thread_workspace_scope.sql) separates workspaces within one Runtime from other spaces. It copies the previous choice once at each account, Runtime and project layer, preserving inherited values. Subsequent edits are independent.

Migration [171](migrations/171_browser_queue_control.sql) records the first requested controller for each queue entry and protects a user takeover against idle release. Existing waits default to human control. Both fields belong to live coordination and are excluded from governance restores.

Migration [172](migrations/172_temporary_browser.sql) binds a temporary browser to one node and root conversation. The coordination record holds no website login. Its holder key is excluded from governance restores.

Migration [173](migrations/173_artifact_shares.sql) records independent published copies. [174](migrations/174_external_users.sql) separates external identities from internal membership. [175](migrations/175_download_controls.sql) adds download policy and admission records. [176](migrations/176_follow_artifacts.sql) allows publishers to opt into following a source file. Existing snapshots stay fixed.

The [migration history](../migration-history.json) records the domain, version, filename and SHA-256 of the original SQL bytes. Preserve each domain's accepted prefix, including line endings. Governance version [171](migrations/171_browser_queue_control.sql) belongs to browser queue control. Stop on a conflicting ledger and investigate its origin before upgrading.

The applied checksum of [175](migrations/175_download_controls.sql) includes a final blank line. Git allows that line only at this path. Removing it fails the history check.

For each reviewed addition, append the next numbered SQL file and its history row in that domain. Extend the matching block in [required release files](../required-release-files.txt). Review governance rebuild dispositions before raising the schema version. Append an independent [checkpoint](../../src/release-migrations.ts) based on the approved history. Hash each domain's ordered rows as decimal version, filename and lowercase SHA-256 separated by tabs, with one LF per row. Run `pnpm run verify-release-migrations` at the repository root.

Applied migrations must match the release filenames and checksums. Version 161 identifies verification hosts and 162 identifies coding views. If the ledger records coding views at 161 or thread messages at 162, the upgrade stops without changing the ledger or account data. The deployment CLI can still record the failed attempt. After applying 163, use a rollback package that recognizes the complete 163 ledger.

When rebuilding into 163 from an encrypted governance package at 159, either supported 160, 161 or 162, the Gateway reads the source version’s preference columns and uses the default thread messaging permissions. Packages from 162 onward preserve the coding view choice and import timestamp. Packages at 163 also preserve all three messaging switches.

## Upgrading from 160

Before activating a release, run `pnpm run pg:deploy status` in the candidate Gateway directory with the target database and organization configured. At 160, ordinary startup and `pg:migrate` stop. Read the migration names and checksums, preserve a verified independent backup of the database and managed files, enter maintenance for every organization and wait for writer convergence. Use `pnpm run pg:deploy apply` only after all writers have stopped or are physically isolated. Confirm that status shows no pending SQL, drift or relocation. Verify both releases against that ledger before leaving maintenance.

Invoke the deployment commands only through the `pnpm run pg:*` scripts, which pin `--tsconfig tsconfig.run.json`. A bare `node --import tsx` invocation in the Gateway directory auto-discovers the typecheck `tsconfig.json`, whose paths target `.d.ts` declaration files, and fails module resolution on the `.ts` re-exports inside them.

| Status | Effect of the coordinated apply |
| --- | --- |
| `migration_maintenance=resource` | Preserve 160 and its admission evidence. Install the empty verification tables at 161. |
| `migration_maintenance=verification` and `migration_relocations=160->161` | Move the matching ledger row to 161 without repeating verification SQL. Retain its timestamp, machines and grants. Apply the missing resource SQL at 160 in the same transaction. |

A mismatch in prior history, SQL identity, table inventory, field types, trigger timing and conditions, routine bodies and settings, or the admission index definition blocks the transition. The verification variant also requires `verification_hosts.enabled` to be `boolean NOT NULL DEFAULT false`. Existing machines retain their state. Inspect the package and the source ledger before retrying. Never edit an applied checksum to bypass the check. Both variants of encrypted governance packages use their own inventory. Reconstruction excludes machine grants and transient evidence. A 159 or 160 package requires a separate compatible backup for rollback.

## Import a Gateway SQLite snapshot

Always import an online SQLite backup, not a copied live WAL database:

```bash
sqlite3 "$HOME/harness-gateway-data/gateway.sqlite" \
  ".backup '/tmp/gateway-before-postgres.sqlite'"

HGW_ORGANIZATION_SLUG=internal \
HGW_ORGANIZATION_NAME='Internal Harness' \
HGW_COMPUTE_NODE_NAME=mac-mini \
  npm run pg:import-sqlite -- /tmp/gateway-before-postgres.sqlite
npm run pg:check
```

The importer is transactional and repeatable for one organization. It preserves password hashes, users, projects, origin/owner metadata, mounts, stopped personal instance assignments, memberships, pending and completed project invitations, model policy, prices, quotas, usage, alerts, and audit rows. Imported invitation UUIDs are derived from the organization and legacy SQLite invitation id, so a repeated import updates the same row. Migration 3 makes each existing project creator an `rw` member when needed; administrator-origin legacy projects remain administrator-origin unless the SQLite row explicitly carries user ownership. Gateway startup serializes first-free port allocation with a node-scoped PostgreSQL advisory lock and creates missing runtime rows for active mounted projects from `HGW_INSTANCE_PORT_BASE`; removed operational instance rows release their node-local ports, while schema SQL never embeds deployment port numbers. Login sessions, lockout attempts, runtime/intake tokens, and existing JSONL/Zstd conversations are deliberately not migrated; users sign in again, credentials are reissued, personal transcripts stay in their current session directories, and collaborative PostgreSQL history begins with project-scope conversations created after cutover.

Account quotas use the same canonical decimal account keys as SQLite reads. Dormant numeric aliases are counted in the import report's `skippedQuotaAliases` and do not become effective limits. Each replay restores quota overrides for source accounts, including inheritance when no canonical row exists, and preserves PostgreSQL-only accounts. Invalid quota ids or missing accounts roll back the import. The [quota upgrade guide](../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/model-administration-authority/guide.md) covers intended replacement limits.

SQLite imports accept schema v7 and v9 without modifying the source. A v7 source imports every user with Auto review eligibility disabled; a v9 source preserves its explicit eligibility values and rejects a missing or invalid field. PostgreSQL migration [031](migrations/031_auto_review_eligibility.sql) adds the default-false user grant and includes grant changes in the existing access-invalidation trigger.

Migrations [032](migrations/032_desktop_qualification.sql)–[042](migrations/042_webhook_repository_filter.sql) cover the managed-execution surfaces: desktop qualification policies and per-session confirmations (032/033), per-user terminal qualification policies and revocable terminal-session grants (034/035), webhook delivery receipts with intake windows (036), body-replay aliases binding every seen provider delivery id to one receipt (037), SSH target registration with per-user qualification policies and project sharing (038), administrator-managed webhook endpoints storing structured provider rules, the execution account and runtime target, intake limits, replay windows, and a write-only AES-256-GCM signing secret (039; it also adds the retained verified event payload used by administrator redispatch to `webhook_delivery_receipts`), session-recorded SSH target bindings that keep resumed sessions on the registered host and stop draft reservations from materializing under another target (040), the deployment control plane holding maintenance windows, writer-convergence epochs, an operation ledger, and the backup registry (041), and the endpoints' structured `owner/repo` repository filter (042). Qualification-policy changes ride the existing access-invalidation outbox so connected runtimes re-resolve without restart; webhook secrets decrypt only inside the Gateway and never appear in administrative views.

Migration [159](migrations/159_desktop_owner_generations.sql) recovers the highest recorded Runtime generation for each user or project on each node from retained desktop grants and queued requests. For a bare node UUID, the organization in the resource key must match the node. The migration preserves any higher generation already recorded.

## Gateway runtime and cutover

The running process needs `HGW_DATABASE_URL_FILE`, `HGW_ORGANIZATION_SLUG`, and `HGW_COMPUTE_NODE_NAME`. The organization and node must already exist and remain active. Startup applies pending migrations before binding the HTTP port, and `/healthz` returns `503` when PostgreSQL or either selected record is unavailable.

For a SQLite production migration, stop the Gateway first, create a final online SQLite backup, run the importer against that frozen file, then apply migrations and create and restore-check a PostgreSQL dump. Start the new Gateway only after those commands succeed. Verify a new login, `/admin` assets and APIs, user/project/model/usage/audit views, personal and project runtime proxying, project scope/visibility/participant behavior, `ro` denial, project quota/usage updates, and the private intake port. Confirm the frozen SQLite file's modification time does not advance.

Rollback stops the PostgreSQL Gateway, restores the pre-cutover Gateway artifact that still uses SQLite, and restores the frozen standalone SQLite backup at its configured data path before starting that artifact. Never run both artifacts against user traffic, and never import PostgreSQL writes backward into SQLite. Investigate or preserve the PostgreSQL database separately before another cutover attempt.

## Backup and restore check

```bash
npm run pg:backup
npm run pg:restore-check -- "$HOME/harness-postgres-backups/harness-YYYYMMDD-HHMMSS.dump"
```

`pg:backup` writes a PostgreSQL custom-format dump with owner-only permissions from its first byte, validates its catalog, publishes it atomically, and retains the newest 30 dumps by default. `pg:restore-check` restores one dump into a disposable database and verifies the migration ledger before deleting that disposable database. Keep `HGW_ORGANIZATION_MODEL_CREDENTIAL_KEY_FILE` outside the database with mode `0600`; migration 022 encrypts project and organization API keys with this deployment key, and losing it makes those credentials unreadable.

The named volume and host backup directory are on the same machine. This protects against logical mistakes and a broken container, not whole-host or disk loss. Copy successful dumps to a second machine or NAS before treating this as an enterprise backup.

## Private maintenance connections

Gateway maintenance and `pg:deploy` supply the deployment connection through a pipe. The native `pg_dump` and `psql` argument vectors contain resolved non-password options; the selected password travels in `PGPASSWORD`. The Gateway's scrubbed child environment still retains its explicit PostgreSQL credential exceptions. This prevents database passwords appearing in ordinary command-argument inspection; operating-system administrators and processes allowed to inspect another process's environment can still read them.

Install a C compiler, PostgreSQL client tools, libpq headers and its development library on a maintenance execution host. Build against the same libpq installation used by those clients, after the Gateway workspace dependencies are built:

```bash
npm run build:pg-client -- --pg-config /path/to/postgres/bin/pg_config
```

The adapter is emitted at `gateway/lib/native/hgw-pg-client` (`.exe` on Windows). `HGW_PG_CONNECTION_COMMAND` selects an alternative local resolver command. `HGW_PG_CONNECTION_TIMEOUT_MS` bounds local resolution and wrapper readiness, defaults to `30000`, and accepts positive integers up to `2147483647`. The admitted dump or SQL transaction has its existing cancellation lifetime, rather than this readiness deadline. Missing adapters and incompatible wrappers fail the maintenance operation without publishing a backup or submitting restore SQL. Normal Gateway and node-agent builds remain independent of libpq development tools.

Resolved TLS key passwords, OAuth client secrets and SCRAM keys require an additional private credential transport. The built-in adapter refuses those nonempty fields before exposing client arguments; it does not drop them or attempt weaker authentication.

The deployment connection supplies the database, account and connection settings. Put connection selection in that value, rather than relying on fixed client flags to override unspecified fields. Libpq resolves URI and keyword syntax, duplicate values, service-file selection, environment defaults and passfile fallback. An explicitly selected password retains its exact bytes, including line breaks. Resolution starts and closes a nonblocking auxiliary connection before the actual client; its readiness deadline also bounds resolver startup and DNS work.

Configured wrappers must run `hgw-pg-client` in the PostgreSQL client's execution environment and keep stdin and stdout binary. For example, set `HGW_PGDUMP_COMMAND` to `docker compose exec -T postgres /usr/local/bin/hgw-pg-client pg_dump`, and `HGW_PGRESTORE_COMMAND` to the same prefix ending in `pg_restore`. Install the adapter inside that container against its own libpq. SSH uses the corresponding remote prefix without a pseudo-terminal. `HGW_PSQL_COMMAND` can provide an explicit SQL executor; otherwise its `psql` executable is paired with `pg_restore`. PostgreSQL credential environment forwarding and referenced files must be available on the execution host; a Gateway-local file path is insufficient inside a container or remote computer. POSIX wrapper mode uses `exec` to keep the native client's process identity. Windows maintenance uses the local resolver followed by a direct native client.

A database invocation adds `--hgw-connection-stdin-v1=<32 lowercase hexadecimal characters>`. Stdin starts with a four-byte unsigned big-endian UTF-8 byte count and that many connection bytes, bounded to one MiB and excluding NUL. The adapter resolves the connection and writes exactly `hgw-pg-client/1 <nonce>\n` before native stdout. Gateway strips that prefix from dumps and withholds subsequent restore SQL until it matches. Offline `pg_restore` inspection and rendering carry no marker or connection frame. The local resolver mode `--resolve-stdin-v1 <nonce>` returns a versioned nonce header and bounded NUL-delimited libpq keyword/value pairs on its private stdout pipe; it never emits them to operator output.

Cancellation joins the local command's actual exit and removes partial backup files. A Docker or SSH carrier can outlive or lose its remote connection; transactional restoration retains its separate database lock and verifies the exact coordinating lease before mutation and commit. Carrier cancellation does not certify that a remote SQL transaction has stopped. See the [maintenance decision](../../../.agents/notes/implemented/architecture/2026-09-25-gateway-deployment-maintenance.md).

## Tests

`HGW_TEST_DATABASE_URL` explicitly enables the integration suite:

```bash
HGW_TEST_DATABASE_URL="$HGW_DATABASE_URL" \
HGW_TEST_SQLITE_FILE=/tmp/gateway-before-postgres.sqlite \
  npm run test:postgres
```

It drops only the `harness` schema in the supplied test database. Never point it at production. Coverage includes the immutable migration ledger, administrator-managed Auto eligibility and cross-connection invalidation, escaped-NUL backfill regression coverage, account preference migration and revision conflicts, account-owned conversation display preferences, project theme policy, project Provider profiles and model catalogs, encrypted project credential isolation and readiness, document trash lifecycle columns and retention indexes, organization-qualified document foreign keys, archive-file cleanup ledger, rejection of an unknown migration ledger, organization isolation, arbitrary string session IDs, full JSON round trips including NUL strings, contiguous sequence enforcement, concurrent batch idempotency, nested tool-result search, repeatable SQLite import including project invitations, root-inherited collaboration ACLs, contribution projections, interaction races, shared project runtime allocation from a configured empty-node port base, project document ownership and lineage, personal Provider/model registration history, project default model authorization, project credentials/quotas/usage, archive index lifecycle and retention, and the live authentication, user, project, node-instance, audit, and model-governance services.
