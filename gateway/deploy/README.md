# Production deployment runbook

English | [中文](README.zh.md)

Brings the gateway online on a Linux host with systemd kernel confinement and switches the public domain over to it. Layout used throughout: gateway code at `/srv/harness/gateway`, data at `/srv/harness/gateway-data`, user directories under `/srv/harness/users`, the project-path root at `/srv/harness`, administrator-managed project data under `/srv/harness/projects/admin`, user-created project data under `/srv/harness/projects/user-projects`, shared project runtime homes under `/srv/harness/project-runtimes`, the directory guard at `/srv/harness/plugins/dsh-directory-guard`, and mandatory model governance at `/srv/harness/plugins/dsh-model-governance`.

## Prerequisites

- Linux with systemd, root access, Docker Compose, `sqlite3` for one-time import/rollback, and Node 25 (`/usr/local/bin/node`; adjust unit paths for nvm layouts). Create the non-login `harness-project` account used by shared project units, create each `HGW_PROJECT_PATH_ROOTS` directory, and grant the account the required Unix read/write access to every project directory below those roots. Each configured root becomes one top-level entry in the administrator host browser; the root itself is navigation-only, and imported projects must be strict descendants. Both managed roots must preserve runtime access for directories created later; for example: `install -d -o root -g harness-project -m 2770 /srv/harness/projects/admin /srv/harness/projects/user-projects` (use an equivalent default ACL when group inheritance is not available). The Gateway unit creates ordinary files with `UMask=0077`. New managed project directories receive owner and group access at creation and inherit their parent’s group and default ACL. Existing project directories keep their deployment permissions.
- The pinned dsh release: `npm install -g @deepseek-ai/dsh@0.1.0-rc.8` (upgrades are a version bump + rolling restarts, never a source checkout). Note: locally uncommitted work in a dev clone (for example UI changes) is not in the npm release until it lands upstream.
- DNS/entry control for the public domain (Nginx or Cloudflare Tunnel).
- File descriptors sized to the watched tree on hosts that run the file watcher (HMR profiles or `watch` sessions): the chokidar watcher is verified on macOS 26 (arm64) under a `1048575`-file soft limit with no `EMFILE` (errno -24); a startup `EMFILE` means raising `ulimit -n`, not a watcher defect.
- CPython 3.10 or newer on `PATH`, or an absolute `pythonBin` path, only when a profile mounts the experimental `@deepseek-ai/dsh-experimental-ptc-runtime-python`; the runtime probes the interpreter at load and rejects non-CPython or pre-3.10 binaries, so an older system `python3` cannot be picked up silently (verified: host `python3` 3.9.6 rejected, 3.12.13 passes the runtime suite).

## CoHarness product releases

`VERSION` supplies the CoHarness product version for the release tag, Gateway build stamp, and **Current version** in General Settings. A release PR updates it and adds notes at `gateway/deploy/releases/<version>.md`. Once the latest `ci.yml` push for the exact `master` commit passes every required Gateway, browser and Windows job, create and push the annotated tag `coharness-v<version>`. The [CoHarness Release workflow](../../.github/workflows/coharness-release.yml) validates the tag, builds for macOS arm64, Linux x64 and Windows x64, and stages each archive in an empty directory. The GitHub Release draft contains the same archives and `release-manifest.json`. Verify the draft assets and publish after release acceptance.

Use a trusted tooling checkout outside the release parent. Set `HGW_RELEASE_TOOLS` to that checkout and `HGW_RELEASE_AUTHORITY` to a separate canonical host directory. Deny writes by package scripts and service accounts to both directories. Only the registrar may create completion records. Install the trusted [Linux preflight](verify-installed.sh) as `/usr/local/libexec/harness-gateway/verify-installed.sh` before enabling either unit. Set `HGW_RELEASE_ROOT` to the actual release directory for the Gateway. Windows tasks need the same tool and authority settings. Keep the existing launcher for an unstamped legacy deployment until an independently approved transition is available.

Under `HGW_RELEASE_AUTHORITY/<releaseId>/` retain the original three-platform `release-manifest.json`, the selected `<releaseId>.tar.gz` and a separately approved `approval.json`. The [approval schema](../src/release-admission.ts) requires `version` 1, the exact `package` record, `manifestSha256` over the original manifest bytes, `inputsSha256` from the reviewed tag, the target `host`, `rollback` and `accounts`. Set `accounts.stage` and `accounts.register` to distinct host usernames. Pin organization and node IDs, database name and, when configured, content volume, cluster, database and data directory. Use `content: null` only for a host without a content store. Obtain approval through an independent trusted channel. Grant the staging account read-only access to approvals and tools. Deny access to service credentials and writes to other releases. Verify Windows ACLs separately.

As the staging user, run `pnpm exec tsx scripts/coharness-release.ts stage <manifest> <archive> <releases>` from the trusted checkout. Stage and register the standby first with `rollback: null`. Use a distinct commit-based candidate with a rollback record bound to that standby. Keep `rehearsal.json` and `rehearsal.log` beside the candidate approval. The [staging command](../../scripts/coharness-release.ts) checks both package and input digests, identities, target organization and node, standby Gateway and Runtime digests, log digest, timestamps and the results for governance, content, historical Sessions and document tasks. Only a host with no content store can report `unconfigured`. Rehearse on isolated data before approval. CI single-platform trials never create installation receipts.

Run `verify <release-directory>` with the same tool to compare an installation with the retained archive, or `pair <release-directory>` to recheck the complete candidate and standby. Formal staging writes only the local `coharness-installation.json`. Stop writes by the staging account and its children and revoke write access while preserving the final path and file identities. Run `register <release-directory>` from the trusted checkout as the registrar to recheck the package, installation and rollback evidence before exclusively creating the external `installed.json`. Grant the service and verifiers the required read access. A missing or inconsistent record blocks launch. Reserve managed directories until separately retired. Before switching, quiesce writers and exclude other deployments. Managed activation and rollback require an active target with zero writers, stopped Runtimes and an acknowledgment of the exact maintenance epoch since the last control update. Its heartbeat must fall within both releases’ freshness limits and cannot be in the future. The matching release report must record the active write and maintenance epochs. A plain heartbeat or a legacy report without both values cannot authorize switching. An offline peer with no current acknowledgment must be stale for both releases. After a restore, obtain a new report. Confirm the authorized process identity and hold startup exclusion independently throughout the switch. Supply `switch.json` beside the candidate approval with the raw `approvalSha256`, the live `maintenanceEpoch` string and a bounded ISO `expiresAt`. Maintain exclusion through health confirmation or recovery. A per-transaction migration lock expires before the process switch.

In Admin, **Deployment** shows the release reported by each running Gateway. Details include the full commit, build and installed archive, plus the rehearsed fallback. A legacy Gateway heartbeat or an offline node leaves the last reported version visible with its observation time.

## Install

From the exact release checkout, run `pnpm install --frozen-lockfile && DSH_BUILD_CLIENT_PROFILE=coharness pnpm run build:production`. The production build re-emits the referenced TypeScript projects before bundling Harness and Web. It builds the tree-external plugins and Admin SPA, typechecks the Gateway, and verifies the required CLI, Web, Gateway, Admin, plugin, and migration files against the release manifest.

Nodes executing database backups or restores also need the matching PostgreSQL [private connection adapter](postgres/README.md#private-maintenance-connections). Build it on that execution host before enabling maintenance commands. Linux production builds require a C compiler and static libc development files for the project supervisor.

Install the Linux release's `gateway/libexec/hgw-runtime-supervisor` using `install -D -o root -g root -m 0755 gateway/libexec/hgw-runtime-supervisor /usr/local/libexec/hgw-runtime-supervisor`. Keep the executable and its parent directories writable only by root. The configured path must be visible through every project unit's mount policy. Before switching an existing node, drain every project and Steward unit still using the shared account before replacing the installed supervisor. The replacement also isolates IPC and mounts a private `/dev/shm`. Confirm the runtime stop receipts before allowing new allocations. Run `pnpm --dir gateway run test:linux-project-supervision` only on a disposable Linux systemd host as root, with the built Gateway and the supervisor artifact available.

For a Windows node, stage the release in its final directory before running `pnpm exec tsx scripts/gateway-runtime-packages.ts` from that directory. This creates release-local junctions to the built workspace packages. Install pinned dependencies on Windows so pnpm can create its native dependency links for the target platform. Run `pnpm run build:production --verify-only` there before activation once the platform-specific runtime digest is recorded.

The Gateway directory is not a pnpm workspace member; its external runtime dependencies (`ws`, `argon2`, `better-sqlite3`, `pg`, `koffi`) come from `npm install` inside it. npm prunes the `node_modules/@deepseek-ai/*` junctions as foreign entries, so run `npm install` before `gateway-runtime-packages.ts` — or rerun the link script after it — and never treat the links as surviving an install. Update `HGW_RELEASE_ROOT` in the Gateway environment file to the new release before restarting the scheduled tasks; startup refuses a Gateway directory outside the configured release root.

1. Copy the built `gateway/` directory and every sibling package listed in `GATEWAY_RUNTIME_PACKAGES` in `scripts/gateway-runtime-packages.ts`, preserving their repository-relative locations; `build:production` emits the Gateway entry and its local modules under `gateway/lib/` and creates the relative `gateway/node_modules/@deepseek-ai/*` links required by the compiled ESM graph — one per workspace package in `GATEWAY_RUNTIME_PACKAGES`; `validate_release` refuses a compiled release missing any of them. Run `npm install && npm rebuild better-sqlite3 argon2` in the Gateway directory with the production Node, then start `lib/index.js` with plain Node. The compiled Gateway keeps `@deepseek-ai/dsh-llm/discovery` as a package import, so the sibling package's built `lib/` and generated link are part of the release; no source `tsx` loader is used for a new activation. The release controller still accepts a legacy source-only release when it is the rollback target. `public/admin` is gitignored, so copy from the checkout only after `build:production` has produced it. Copy `native/system/` to `/srv/harness/native/system` as well: the flock binding and Landlock launcher `bin/` payloads are gitignored build outputs, so a source archive alone cannot provide them, and `validate_release` refuses a compiled release whose host-platform payloads are absent.
2. Copy the built `plugins/dsh-directory-guard/` directory to `/srv/harness/plugins/dsh-directory-guard` and `plugins/dsh-model-governance/` to `/srv/harness/plugins/dsh-model-governance`. The pinned npm dsh runs plugin `lib/` under plain Node, not tsx. Model governance is mandatory even when `HGW_GUARD_PATCH=off`.
3. Write the company default credentials to `/srv/harness/gateway-data/company.env` (`DEEPSEEK_API_KEY=...`, mode 600). Every runtime start copies it to `$DSH_HOME/.env`; personal keys set from Settings live in `.credentials.yaml` and outrank it, while shared project runtimes expose credential settings read-only and use the company source.
4. Start [`deploy/postgres/`](postgres/README.md), apply its migrations, and create the mode-`0600` database URL file. Import the frozen SQLite control plane or create the configured organization and compute node before starting the Gateway.
5. Create owner-private `/srv/harness/gateway-data/principal-keys` and `/srv/harness/gateway-data/runtime-credentials`, plus `/srv/harness/project-runtimes` and the project roots. Provision both managed roots with group inheritance, for example `install -d -o root -g harness-project -m 2770 /srv/harness/projects/admin /srv/harness/projects/user-projects`; directories imported through an explicit path still need an explicit `harness-project` read/write grant. Copy `deploy/harness-gateway.service` to `/etc/systemd/system/`; adjust the database URL file, `HGW_ORGANIZATION_SLUG`, `HGW_COMPUTE_NODE_NAME`, `HGW_PUBLIC_ORIGINS`, `HGW_PROJECT_PATH_ROOTS`, `HGW_PROJECTS_ROOT`, `HGW_USER_PROJECTS_ROOT`, project-runtime account/root, principal/credential directories, plugin paths, and other host paths, then run `systemctl daemon-reload && systemctl enable --now harness-gateway`.
6. A database with no users causes first boot to create `/srv/harness/gateway-data/bootstrap-admin-password` (mode `0600`) and log only its path. Read it as root, sign in once, change the password, and remove the file with `shred -u` or an equivalent owner-only deletion. Existing deployments that exposed the password in the journal must rotate that administrator credential manually and review retained logs.

The Admin Archives channel is enabled by PostgreSQL migration 015. Set `HGW_ARCHIVE_RETENTION_DAYS` (default `30`) for the recoverable trash window. Runtime archive snapshots are reconciled through the private Gateway API; keep runtime homes and the Gateway archive index on the same backup plan. Personal transcript bodies remain in runtime-owned storage and are loaded on demand by an administrator view.

Managed desktop is opt-in per node. Install the Cua Driver application on the host and grant it the OS desktop permissions, provision the published `@deepseek-ai/dsh-experimental-computer-use-cua-driver-mcp` package directory (copy the built package to `packages/experimental/computer-use-cua-driver-mcp` under the release root, or point `HGW_DESKTOP_DRIVER_PACKAGE` at an absolute package directory), and set `HGW_DESKTOP_ID` to the node-local desktop identifier. Every launched runtime then mounts the computer-use service and that provider and publishes the managed desktop policy; `HGW_DESKTOP_DRIVER_COMMAND` and `HGW_DESKTOP_DRIVER_ARGS` replace the `cua-driver` lookup and `mcp` arguments when the deployment needs a pinned path or `--direct`. Administrators qualify users and projects on the Desktop coordination page, and each participant applies for the live root Session and desktop in the composer before a driver call runs; the application only records consent, the first driver operation acquires the lease, competing conversations queue in arrival order, and `HGW_DESKTOP_IDLE_TTL_MS` (default thirty minutes) expires an unused application and releases a disused desktop. `HGW_DESKTOP_PREVIEW` offers the task-starting account the window pictures its Agent observes. With `HGW_DESKTOP_ID` unset, runtimes mount no driver and the driver package is never read.

Human VNC access is configured separately with `HGW_REMOTE_DESKTOP=on|off` (default `on`). Set `off` on nodes that do not serve configured VNC endpoints: new managed Runtime profiles disable the VNC provider and stream without referencing the Gateway’s private desktop files. The controller retains authenticated empty target lists and structured unavailable responses; desktop-environment metadata stays enabled. Keep `on` for explicitly configured external VNC servers even on headless hosts. This setting is available in node deployment configuration; saving does not apply it, and applying requires quiesced maintenance. Do not change file permissions or stop active tasks to work around missing desktop configuration.

With the Systemd launcher, the node Gateway owns `endpoints.json`, `grants.jsonl`, and `audit.jsonl`. It binds the directory to the configured organization before serving VNC state and keeps the existing audit file owner-only. Administrators in that organization can inspect retained history. Members see events carrying their account ID. Each Runtime reads and updates desktop state through its authenticated Gateway connection. Required new recordings are written to that Runtime’s `$DSH_HOME/remote-desktop/recordings`. Historical recordings remain in the deployment directory. The Admin audit list requires an event kind and numeric timestamp and preserves additional fields on valid historical entries.

## Per-user provisioning

Before writing systemd credentials or allocating a process, startup verifies the configured Unix account. A missing account is a deployment preparation error; the default personal-account template uses `deploy/provision-user.sh <username> <HGW_USERS_ROOT>` on that computer. Runtime allocation and computer-use permission do not create operating-system accounts.

Create the user in `/admin`, then run `deploy/provision-user.sh <username>` once as root: it creates the `harness-<username>` system account and chowns `/srv/harness/users/<username>/{home,dsh}`. The personal unit is rendered automatically on every start from the user's current grants. An administrator-origin project either gets a managed `0770` directory below `HGW_PROJECTS_ROOT` or imports an existing directory selected below `HGW_PROJECT_PATH_ROOTS`; imported directories need an explicit `harness-project` read/write grant. A user-origin project remains name-only and allocates an empty directory below `HGW_USER_PROJECTS_ROOT`; the setgid/default-ACL setup above supplies the project unit's access, and the creator becomes its `rw` owner. Both origins allocate one shared runtime, support `ro`/`rw` invitations, and use the same conversation and folder scope. Project directories cannot overlap user data, runtime or credential data, Gateway/release/plugin code, user-managed project storage, or another project. Membership and personal directory-permission writes restart a live personal runtime when required; project ACL checks are request-time and do not require a shared runtime restart. Administrators retain the `danger-full-access` preset in both personal and project scopes, while a project runtime remains kernel-confined to its path.

## Database cutover and rollback

Stop the existing Gateway before the final import so no SQLite write can race the authority change. Create an online SQLite backup, import that standalone file into the configured PostgreSQL organization/node, then run `pg:backup` and `pg:restore-check`. Start the PostgreSQL Gateway only after all four operations succeed. Authentication sessions and intake tokens are deliberately absent from the import, so a new login and freshly projected instance policy are expected.

Keep the frozen SQLite backup and the exact pre-cutover Gateway artifact together. Rollback stops the PostgreSQL Gateway, restores those two artifacts, and starts only the SQLite version. Do not copy a live WAL database, run both versions simultaneously, or attempt to merge PostgreSQL writes back into SQLite. PostgreSQL remains preserved for diagnosis and a later clean cutover.

## Android shell and push providers

The Android application id is `com.coharness`. Register that exact id in JPush and, when used, Firebase and Huawei consoles. The shell can use JPush alone or combine it with FCM and optional vendor channels. Keep all credentials outside Git.

For JPush, set `JPUSH_APPKEY` as a Gradle property or environment variable when building. The shell initializes JPush only after Android notification permission is granted and remembers that consent for later launches. The module defaults to JPush `6.2.0`; enable vendor plugins with `JPUSH_ENABLE_HUAWEI`, `JPUSH_ENABLE_FCM`, `JPUSH_ENABLE_XIAOMI`, `JPUSH_ENABLE_OPPO`, `JPUSH_ENABLE_VIVO`, `JPUSH_ENABLE_MEIZU`, or `JPUSH_ENABLE_HONOR`. Huawei requires `apps/android-shell/android/app/agconnect-services.json`; FCM requires `apps/android-shell/android/app/google-services.json`. These files are deployment inputs and must not be committed.

For Gateway delivery, store the JPush Master Secret and any Firebase service-account JSON on the host with mode `0600`. Set `HGW_JPUSH_APP_KEY` and `HGW_JPUSH_MASTER_SECRET` together for JPush. For FCM also set `HGW_FCM_PROJECT_ID` and `HGW_FCM_SERVICE_ACCOUNT_FILE`. Normal Gateway startup applies PostgreSQL migration 010, which keeps FCM and JPush registrations unique per provider.

Build the shell against the deployed Web UI with a Java/Android SDK toolchain. For example, use `DSH_ANDROID_WEB_URL=https://harness.example.com/ pnpm --dir apps/android-shell run build` and `DSH_ANDROID_WEB_URL=https://harness.example.com/ pnpm --dir apps/android-shell run cap:sync`, then `cd apps/android-shell/android && ./gradlew assembleRelease`. Publishing ordinary Web UI assets does not require another APK; rebuild only for native project, permission, package, icon, or notification-handler changes. A completed AI turn sends the creator's devices a notification containing the session id and event sequence, and tapping it opens the existing Web UI session.

## TLS entry and cutover

Point the public domain at the gateway and close the direct instance port. The `/admin` deployment page can manage Cloudflare Tunnel directly — a zero-account quick link or a fixed hostname on your own Cloudflare zone — instead of the manual Nginx path below; tunnel mode also works without a domain you control. Nginx server block essentials:

```nginx
map $http_upgrade $connection_upgrade {
  default upgrade;
  '' '';
}

upstream harness_gateway {
  server 127.0.0.1:8899;
  keepalive 64;
}

server {
  listen 443 ssl;
  http2 on;
  server_name harness.example.com;
  gzip on;
  gzip_types application/json application/javascript text/javascript text/css image/svg+xml text/plain;
  location / {
    proxy_pass http://harness_gateway;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_set_header Host $host;
    proxy_set_header Origin $http_origin;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_read_timeout 300s;
  }
}
```

Multi-computer deployments over high-latency PostgreSQL tunnels keep warm pool connections with `HGW_DATABASE_MIN_CONNECTIONS` (for example `2` on remote computers), relax idle access-invalidation polling while `LISTEN` is connected via `HGW_ACCESS_INVALIDATION_HEALTHY_POLL_MS` (default `15000`), cache remote bridge node attestations via `HGW_NODE_SERVICE_IDENTITY_CACHE_MS` (default `5000`), enable primary-delegated personal read admission via `HGW_NODE_SERVICE_PREPARED_READ_DELEGATION=on` (default `off`), cache authorized remote immutable plugin bundles on the center via `HGW_RUNTIME_ASSET_CACHE_MAX_BYTES` (default `33554432`), and absorb short cold-start waits via `HGW_RUNTIME_PREPARE_WAIT_MS` (default `1500`). Reused connections recheck the current node lease. The primary verifies authorization and Runtime generation again before delivering a delegated response.

Login failures lock a username only for the client source that produced them, and 20 failures from one source across usernames lock that source; IPv6 sources are grouped per /64. The Gateway reads the client address from the rightmost `X-Forwarded-For` hop not listed in `HGW_TRUSTED_PROXIES` (default `127.0.0.1,::1`), so the entry must append that header as above; Cloudflare Tunnel supplies it already. Without it, every request shares the loopback source and only the per-username lock applies.

Cutover checklist: set `HGW_PUBLIC_ORIGINS=https://harness.example.com` (Secure cookies switch on it), reload the entry to upstream `127.0.0.1:8899`, then **stop the previously exposed single dsh instance** (or rebind it to loopback) — after cutover nothing but the TLS entry may reach the host ports.

## Acceptance

- Gateway behavior: `HGW_ACCEPT_DATABASE_URL=postgresql://.../harness_accept bash scripts/accept-phase1.sh` (a disposable PostgreSQL database whose name ends in `_test`, `_accept`, or `_acceptance`; no API key).
- Kernel confinement: log in once as the test user so the unit starts, then `sudo bash scripts/accept-phase2.sh <user> <other-user> [ro-path] [rw-path]` — verifies peer invisibility, own-home writes, `ProtectSystem`, ro/rw grant semantics from inside the mount namespace. Re-run it after switching the session to `danger-full-access`: the kernel boundary must hold unchanged.
- Collaboration: use two test users in one project to verify shared history and participant attribution, then change one member to `ro` and confirm the composer plus direct Host write/approval paths refuse it; verify a private conversation is absent for the second member.
- Project lifecycle: create a user-origin project from an account, accept an invitation, and verify the Admin project list distinguishes administrator-origin and user-origin records. Log in as an administrator in both personal and project scopes and verify `fullAccess` is exposed; verify a regular member cannot select the preset through `/permission` or a new-session default.
- Reboot resilience: `reboot`, then confirm `harness-gateway` is active and personal/project logins re-reach working runtimes.

## macOS variant (launchd, tunnel entry)

A macOS host behind a tunnel runs the Gateway with `HGW_LAUNCHER=local` and launchd instead of systemd. The launchd job executes a stable copy of [`macos/release-control.sh`](macos/release-control.sh) outside the release tree, and its working directory is the stable releases root. The plist and host environment must not independently reference `current`; the controller resolves `current` once per Gateway start and exports that canonical directory as `HGW_RELEASE_ROOT`. The [atomic macOS release lifecycle](../../.agents/notes/implemented/process/2026-08-18-atomic-macos-gateway-releases.md) records the ordering and rollback decision.

Install the controller outside directories that release cleanup can remove, then create its owner-controlled environment file:

```sh
install -d -m 700 "$HOME/.local/libexec/harness-gateway" "$HOME/.config/harness-gateway"
install -m 700 gateway/deploy/macos/release-control.sh "$HOME/.local/libexec/harness-gateway/release-control.sh"
touch "$HOME/.config/harness-gateway/launch.env"
chmod 600 "$HOME/.config/harness-gateway/launch.env"
```

`~/.config/harness-gateway/launch.env` contains the stable host configuration. Keep deployment-specific project, credential, push, and quota variables here as needed, but do not set `HGW_RELEASE_ROOT`, `HGW_DSH_COMMAND`, `HGW_DSH_REPO_ROOT`, `HGW_MODEL_GOVERNANCE_PACKAGE`, or `HGW_GATEWAY_DIR`; the controller and Gateway derive those from one release:

```sh
HGW_NODE=/Users/ACCOUNT/.nvm/versions/node/v25.8.1/bin/node
HGW_RELEASES_ROOT=/Users/ACCOUNT/harness-gateway-releases
HGW_DATABASE_URL_FILE=/Users/ACCOUNT/.config/harness-gateway/database-url
HGW_DEFAULT_ENV_FILE=/Users/ACCOUNT/harness-gateway-data/company.env
HGW_COMPUTE_NODE_NAME=mac-mini
HGW_ORGANIZATION_SLUG=internal
HGW_PORT=8899
HGW_INTAKE_PORT=8900
HGW_PUBLIC_ORIGINS=https://harness.example.com
HGW_USAGE_TIME_ZONE=Asia/Shanghai
HGW_USERS_ROOT=/Users/ACCOUNT/harness-users
HGW_PROJECT_RUNTIMES_ROOT=/Users/ACCOUNT/harness-project-runtimes
HGW_PRINCIPAL_KEY_DIR=/Users/ACCOUNT/harness-gateway-data/principal-keys
HGW_RUNTIME_CREDENTIAL_DIR=/Users/ACCOUNT/harness-gateway-data/runtime-credentials
```

The LaunchAgent uses only stable paths. Replace `ACCOUNT`, load the plist with `launchctl bootstrap`, and keep the tunnel upstream at `http://127.0.0.1:8899`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.maycran.harness-gateway</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Users/ACCOUNT/.local/libexec/harness-gateway/release-control.sh</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/ACCOUNT/harness-gateway-releases</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>/Users/ACCOUNT</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>/Users/ACCOUNT/Library/Logs/harness-gateway.out.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/ACCOUNT/Library/Logs/harness-gateway.err.log</string>
</dict>
</plist>
```

Enter maintenance once. For a managed Gateway, wait for a fresh release report after the last control update and match it to the node heartbeat before stopping. Confirm the write and maintenance epochs. Check the heartbeat limits for the current and candidate releases, then for the candidate and approved standby. The standby may differ from the current release. A package registration or a version visible in Admin alone cannot authorize a switch. If the running release cannot report both epochs, keep it in maintenance and arrange an independently approved transition with exclusive startup rights. Never fill in historical reports from current control data.

Stay in the same maintenance window. If maintenance was requested again, recheck the new report before stopping a managed Gateway. Verify that every personal and project Runtime, long task, schedule and background writer has stopped before pausing launchd automatic launch and stopping the Gateway. An idle browser is not evidence of shutdown. Keep the job registered, disable its automatic launch with `launchctl disable gui/$(id -u)/com.maycran.harness-gateway`, and stop it only after that verification. The controller never stops a Gateway or Runtime. Activate a fully built release through the controller:

```sh
CONTROL="$HOME/.local/libexec/harness-gateway/release-control.sh"
RELEASE_NAME=coharness-REVISION
"$CONTROL" preflight
"$CONTROL" activate "$HOME/harness-gateway-releases/$RELEASE_NAME"
"$CONTROL" status
```

`launchctl disable` applies to future bootstraps and does not change the currently loaded job: after `launchctl stop`, the still-loaded KeepAlive job respawns inside its throttle window, and the activation inspection refuses a running Gateway. When that happens, patch a copy of the plist with `KeepAlive` and `RunAtLoad` set to false, `bootout` the job, and bootstrap the patched copy so the job stays registered without running. Activate the release, then restore the original plist with a final `bootout`/`bootstrap` pair so the candidate runs under normal KeepAlive supervision.

During maintenance the Gateway accepts an authenticated resource completion from the generation that owns the reservation when the database write epoch matches. The Runtime can then settle its reserved capacity before exit.

Upgrades retain unassigned data from deleted accounts without granting it to a Runtime. Archive cleanup with no proven computer remains paused. Missing assignments for active accounts or projects still block the upgrade. Governance migration 158 pins the personal document digest to UTC. If existing approvals use another zone, run the migration in the original zone so it can verify every retained source. A mismatch stops the upgrade without changing approvals.

Managed activation, startup and rollback require the full approved governance ledger through [177](postgres/README.md). The managed macOS controller also verifies the currently selected installation. If that registered version ends at 176 or earlier, leave the deployment and database unchanged. This controller cannot switch away from that installation in place. Proceed only with verified, compatible current, candidate and standby installations under an independently approved and rehearsed maintenance procedure. A release ending at 176 cannot serve as that standby. A legacy installation can apply a compatible forward prefix only on its separate upgrade path. The configured [node content volume](node-content/README.md) must already match its own shipped migration sequence through 20.

Activation rejects a running Gateway, retained release Runtime processes or an unavailable process inventory. Under the activation lock, it checks the candidate's live governance migration ledger against the shipped checksums before changing `current`. The controller enables and starts the registered Gateway after those checks. Success requires the exact release, PID and cwd.

A governance ledger ending at either variant of 160 needs an [explicit maintenance upgrade](postgres/README.md) before activation. Validate the full approved ledger before installing a managed fallback.

Installations with the [push-only governance migration ledger](../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/push-migration-lineage/guide.md) require a coordinated apply before activation.

Managed activation uses only the approved standby. An explicit `--rollback-target <directory>` must match it. Only a legacy transition can default to the previous selection. After a failed candidate and its Runtime processes have exited, the controller pauses automatic launch. It verifies that the fallback uses the same configured databases and that their live migration names and checksums exactly match its packaged files. A compatible fallback can then start. An older or unverifiable fallback leaves the candidate selected with automatic launch paused. Stay in maintenance and stage a release compatible with the installed schemas. If the candidate only sent a startup heartbeat, or the last qualified report expired, keep automatic launch paused. Use a separately approved recovery with exclusive startup rights to obtain a fresh report from a verified writer. Retry managed `activate` only with current evidence and a valid switch permit. The probe reads ledgers and the failed activation leaves committed migrations in place. A candidate that still owns work or cannot be inspected stays selected without receiving a signal.

Use the compiled schema checker from the trusted tools checkout for managed releases. The following checker selection applies only to legacy releases. Install the updated stable controller. The candidate, the previously selected release or the explicit fallback must supply `gateway/lib/release-schema-check.js`. The controller can use that verifier for an older compiled fallback or an implicitly selected source release when their installed code and migration files prove compatibility.

After copying a Windows release, recreate its installation package junctions for the staged directory. Use the staged CLI package manifest as the installation anchor and resolve the managed Web profile through `createRuntimeResolution`. Check the real paths of installation packages against the staged release root before activation. An inherited junction to an earlier release can keep loading the previous Host or browser bundle even when the new Gateway reports ready.

On Windows, `-TaskName` and `-AlsoWatch` name tasks in the scheduler’s root folder. Spaces are supported. Commas and semicolons separate peer names. Percent signs, control characters, and characters reserved in Windows filenames are rejected. Windows manual `node-agent-task.ps1 -Restart` and `-Uninstall` require the task to contain exactly one action owned by that script. Other enabled tasks in the installation must be paused and all Gateway/Runtime processes confirmed stopped first; unknown inventory refuses the operation. Normal watchdog recovery is unchanged. Do not use older deployment helpers that call `taskkill /T /F`, stop Runtime supervisors, or sweep a Gateway process tree. When work cannot safely stop, validate a candidate with separate databases, identities, directories and ports instead of replacing production.

Activation, automatic rollback and pruning share the release operation lock. Pruning refuses to run during an activation and protects the current release, process references and open files.

```sh
OLD_RELEASE_NAME=coharness-OLD-REVISION
"$CONTROL" prune "$HOME/harness-gateway-releases/$OLD_RELEASE_NAME"
```

Set explicit writable `HGW_PROJECT_RUNTIMES_ROOT`, `HGW_PRINCIPAL_KEY_DIR`, and `HGW_RUNTIME_CREDENTIAL_DIR` paths owned by the launchd account. The administrator host browser starts at `/`, and mounted external disks appear below `/Volumes`; grant the process the required macOS Privacy & Security file access, including Full Disk Access when selected directories require it. Kernel directory confinement does not exist on macOS, so personal and shared project processes rely on the directory-guard plugin and ordinary account permissions; treat this as a trusted-team deployment. Cutover disables the previous direct-instance LaunchAgent so RunAtLoad cannot revive it.

Gateway startup waits with bounded exponential backoff when PostgreSQL is temporarily unavailable (`HGW_DATABASE_STARTUP_RETRY_INITIAL_MS` and `HGW_DATABASE_STARTUP_RETRY_MAX_MS`). Credential, migration checksum, and inactive-organization errors are not retried. Keep the PostgreSQL container under its `unless-stopped` policy and run `docker compose up -d --wait` after Docker Desktop or host recovery; the Gateway must remain unready until the database and selected organization/node are available.

The default database client reports peer EOF before local shutdown as `08006`, including after TLS negotiation, so connection or startup-query interruption can enter the existing retry policy. It preserves PostgreSQL refusal codes and TLS verification failures; intentional connection shutdown does not report a connection failure. Ordinary data queries still propagate failure without automatic repetition; conversation reads use their existing temporary-dependency error. Explicitly supplied custom `Client` implementations own their transport errors.

## Upgrades and backup

[Current-node configuration](node-configuration/README.md) covers administrator settings, the independent configuration worker and local recovery. Saving and applying are separate actions.

Upgrade dsh: `npm install -g @deepseek-ai/dsh@<next>` on Linux staging, run both acceptance scripts plus the collaboration smoke, then roll production runtimes one by one (stop and start through instance management, or let idle-stopped runtimes pick the new binary on next access; [Runtime admission](../README.md#performance-and-runtime-admission) defines unit naming and stop markers). Linux Gateway upgrades replace `/srv/harness/gateway`, apply PostgreSQL migrations, then restart `harness-gateway`; a protocol/package change also requires rolling runtime restarts. macOS release deployments use the controller above so Gateway and local runtimes always come from one immutable directory. Database: install `deploy/postgres/backup-postgres.sh` under cron, retain its restore-checked dumps, and copy successful dumps to a second machine or NAS.
