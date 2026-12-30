# @deepseek-ai/dsh-directory-guard

English | [中文](README.zh.md)

An out-of-tree dsh plugin bundle that enforces per-user directory permissions **inside** a dsh instance, as the philosophy-native counterpart to the gateway's OS-level (systemd) enforcement. See the platform design doc §7 and §14.

File patches and Office tools authorize the canonical paths selected by their filesystem provider before inspecting or changing any file. Workspace file RPCs use the same grants through the Host `workspace-files/authorize` event. The listener checks the canonical provider path before metadata or content is read and returns `FS_PERMISSION_DENIED` outside every grant. It is removed with the tool listener on plugin disposal. This closes the read path independently of model tools; it does not add a second grant store.

Develop this private plugin inside the checkout. Its npm lock points to the local workspace packages for required Host peers. The deployed Host supplies those services at runtime. Both directory pickers are direct dependencies. The Gateway runtime peer remains optional.

## What it does

- Checks known tool paths before approval and again at the final tool guard. Structured file tools authorize the resolved target immediately before file access.
- Re-states the regular-user `permission` preset table **without `danger-full-access`** (`cordis.patch.yml`). Gateway-managed administrators append `cordis.admin.patch.yml`, which restores the shipped Full access preset after the restricted table.
- Disables `directory-picker-auto` and mounts the browse host/client pair, so a public-domain browser gets the in-app Select Workspace Directory dialog instead of an OS chooser on the host display.

## Enforcement rule

Grants are `{ path, mode: 'ro' | 'rw' }` entries and may also carry a `label` (display name for the browse root list). Enforcement reads only `path` and `mode`; extra fields are ignored. A regular user's home is always `rw`; a gateway-managed administrator receives one `rw` grant for the filesystem root. For each tool call with a known path argument:

The local filesystem and grant loader use the host filesystem’s canonical path spelling. The most specific grant applies to a path. Directory views omit entries whose resolved targets fall outside the grants.

| Tool | Path arg | Operation |
|---|---|---|
| `read`, `read_image` | `file_path` | read |
| `write`, `edit` | `file_path` | write |
| `str_replace_editor` | `path` | `view` = read; `create`/`str_replace`/`insert` = write |
| `grep`, `glob` | `path` (defaults to the session cwd; patterns and `include` filters stay with the search engine) | read |
| `lsp` | `file_path`, plus the session cwd it indexes as the workspace | read |
| `present` | every `files[].path` | read |
| `office_render`, `office_convert`, `office_recalculate` | resolved input | read |
| `apply_patch` | resolved source and destination paths | write |
| any other tool | `file_path` | read |

- **write** to a target not inside an `rw` grant → denied.
- **read** of a target outside every grant → denied.
- Relative paths use the Session working directory (`ctx.workingDirectory`; the process cwd for calls without an agent). Each path is classified as `ctx.fs.processPath(await ctx.fs.resolve(path, { cwd }))`, the canonical target the filesystem backend opens, so symlinks are followed before `..` exactly as the backend follows them. A path the backend cannot resolve is denied.

## Boundary (honest limits)

Forwarded work permits reads of granted files, signed replies through `send_thread_message` and, on results, `wait_threads`. The messaging plugin can resolve the original bare title to a signed follow-up address. A consultation branch permits only the reply tool.

For a Gateway-signed change between the same user’s chats, `write`, `edit` and `str_replace_editor` must resolve inside the destination chat’s physical working directory and match a read-write grant. A writable sibling directory remains out of scope. An unsigned task, a result or a round extension grants no writes. Commands, history searches and delegation require a direct instruction in the destination chat.

For direct instructions the gate covers the **structured-path fs tools** above. It intentionally does **not** parse `bash` (arbitrary `cd`/commands) or the workspace/host API surface (`workspace.create`, `host.listDirectory`). Those are bounded by:

- the dsh `ctx.sandbox` layer, and
- **on Linux production, the systemd mount-namespace** confinement per instance (the authoritative read+write boundary).

On macOS dev (no systemd) this plugin is the primary directory enforcement for regular users. An administrator's root grant and Full access selection intentionally expose every path available to the Gateway process account.

## Grants handoff

The gateway writes the user's role-aware grants to the instance's `$DSH_HOME/directory-grants.json` before every start. The plugin reads `$DSH_DIRECTORY_GRANTS` (or `$DSH_HOME/directory-grants.json`) once at load; the gateway restarts the instance on any grant or role change, so a live process always reflects current grants.

## Upstream coupling (sync strategy)

All dsh-internal imports (`Context`, `ToolExecution`, `PreToolDecision`, `ctx.fs`, `ctx.workingDirectory`) live in the single file [`src/dsh-adapter.ts`](src/dsh-adapter.ts). An upstream rename touches that one file. `src/grants.ts` and `src/guard.ts` have no dsh dependency; `guard.ts` receives path resolution as a function, and its unit tests pass the `dsh-fs-local` backend's resolution.

## Mounting

Build this private plugin only from a full repository checkout. [The production build](../../scripts/build-production.ts) emits the Harness declarations before compiling the plugin. The plugin's `package-lock.json` omits both directory picker packages and several peer dependencies, so standalone `npm ci` is unsupported. The Gateway test build uses a separate transpile-only configuration.

- **Dev (source workspace):** make the package resolvable (link it into the profile / workspace `node_modules`), then boot with the patch: `pnpm dsh web --patch plugins/dsh-directory-guard/cordis.patch.yml`.
- **Production (pinned npm dsh):** `dsh plugin --profile <name> add <this package>`, which installs it into the profile and activates its `dsh.bundle` patch.

Inspect the composed tree without booting: the regular `cordis.patch.yml` should show a `directory-guard` row and a `permission` table without `danger-full-access`; appending `cordis.admin.patch.yml` should restore that preset while retaining the guard and browse rows.

## Tests

`npm test` runs the `grants` and `guard` suites plus the deny-wording snapshot (`guard.snapshot.spec.ts`) that pins the model-visible denial text. `npm run typecheck` verifies the dsh-typed wiring against the built dsh declarations.

## Remaining verification (manual, needs a model/API key)

Boot a real instance with the plugin mounted and drive a denied tool call end to end (agent attempts a write outside its grants → gate returns the deny result). This is the same manual bucket as the gateway's two-user e2e.
