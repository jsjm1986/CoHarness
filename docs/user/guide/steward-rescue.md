# Run an independent maintenance service on each computer

English | [中文](steward-rescue.zh.md)

## Summary

An independent rescue service lets a trusted operator use a computer's terminal and coding agent without the main Gateway, its PostgreSQL database, or its model proxy. Each computer owns its service and local history. The main application can display an entry, but it neither authenticates the rescue operator nor controls the service. Keep each computer's direct HTTPS address available outside the main application.

## Table of Contents

- [Prepare an isolated installation](#prepare-an-isolated-installation)
- [Generate service files](#generate-service-files)
- [Configure independent access](#configure-independent-access)
- [Advertise the entry](#advertise-the-entry)
- [Verify and operate](#verify-and-operate)

<a id="prepare-an-isolated-installation"></a>

## Prepare an isolated installation

Use a complete built runtime whose dependencies and frontend assets are inside its own versioned installation directory. Keep it outside ordinary source, release and state directories. Do not use a `current` alias or link dependencies back into an ordinary installation. The deployment preflight resolves paths and rejects external symbolic links. Include the [runtime closure](../../../python/sdk-runtime/package.json): a CLI-only production deployment can omit required peer libraries.

Choose a non-root maintenance account with the filesystem permissions it needs. Run file generation as that account. On POSIX, the state directory must be owner-private; on Windows, prepare an owner-private ACL before writing files. Do not copy the main system's credentials or session directories. Independent credentials require their own provisioning and revocation.

<a id="generate-service-files"></a>

## Generate service files

Create an operator-owned JSON document. This macOS example uses placeholder paths and a reserved example hostname; replace every deployment value:

```json
{
  "nodeKey": "maintenance-node",
  "platform": "darwin",
  "installationRoot": "/Users/operator/rescue-releases/pinned-version",
  "managedRoots": ["/Users/operator/harness-releases", "/Users/operator/.harness-gateway", "/Users/operator/.dsh", "/Users/operator/harness-source"],
  "stateRoot": "/Users/operator/rescue-state",
  "nodeBinary": "/opt/homebrew/bin/node",
  "operatorHome": "/Users/operator",
  "serviceUser": "operator",
  "toolPath": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
  "publicUrl": "https://rescue-node.example.test/",
  "port": 19099
}
```

`managedRoots` must include every ordinary installation and state root that this service must not depend on. `nodeKey` names the local service; it is not a main-system compute-node UUID. Select `linux` or `win32` for other hosts and use that platform's absolute paths. Windows also requires `windowsSystemRoot`.

Windows rejects SYSTEM identities. `windowsLogonType` defaults to `Password`; select `S4U` for passwordless local batch logon with `LeastPrivilege`. S4U does not carry Windows network credentials, so do not depend on authenticated network shares or Windows integrated authentication.

From a checkout with development dependencies installed, validate on the target computer, then explicitly write the files:

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts /absolute/rescue.json
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts /absolute/rescue.json --write
```

The first command creates no state. The second creates private directories and fresh files under `<stateRoot>/service`; an existing service directory is an error, not permission to overwrite a deployment. Review partial output after a failure. Neither command installs, starts, stops or restarts a service.

The generated plan selects `dsh --profile web` with the [rescue overlay](../../../apps/cli/config/examples/steward-rescue/cordis.patch.yml), a loopback listener by default, explicit trusted authorities and a clean environment. It uses `<stateRoot>/home` for Harness data and `<stateRoot>/work` as its invocation directory, so the ordinary project's `.env` is not loaded. The overlay disables configuration HMR, client HMR, online plugin management and session upload. Model settings and credentials remain independently configurable in that Harness home.

<a id="configure-independent-access"></a>

## Configure independent access

Each rescue service connects directly to its upstream and keeps its own keys. Leave the main Gateway proxy out of this configuration. Add the Harness checkout as a workspace when needed. Files outside a workspace follow agent approval rules. Interactive terminals have the maintenance account’s operating system permissions.

Sign in to the computer’s HTTPS rescue page and open **Settings → Models → Add provider**. Enter the provider ID, base URL, protocol and API key. Use HTTPS or local loopback HTTP. Choose **Fetch available models**, select the models and confirm, or add IDs manually. Expand each model’s capacity controls to set the context window, output limit, image input and supported reasoning levels according to your upstream. Create the provider and select a model in a new conversation. The service adds a `rescue-` prefix to the provider ID. You can edit or delete each provider on this page. Changing the endpoint or protocol requires a new key. A fresh installation has no preselected provider. Terminals work without a model.

Have the host administrator review and register the generated launchd daemon or systemd unit, or the two Windows scheduled tasks. POSIX supervisors restart the process after exit. On Windows, register `<serviceName>.xml` under the exact `serviceName` at the Task Scheduler root, then register `<serviceName>-watchdog.xml` under the same maintenance account. Give that account permission to run the backend task. Stopping the launcher task requests shutdown of its Web process. The watchdog requests backend startup once a minute, including after a clean exit. The backend ignores a start while already running. Give the HTTPS proxy and tunnel their own supervision. Service installation and upgrades are separate operator actions.

Configure an independently operated HTTPS proxy or tunnel to the generated loopback listener. Preserve the external `Host`, forward WebSocket upgrades, add `Secure` to cookies on the HTTPS leg, and keep the backend port private; see [public deployment](public-deployments.md). Use a distinct origin for each computer, not several path prefixes on one origin. TLS, DNS, tunnel credentials and route activation are operator-provided deployment inputs.

`publicUrl` accepts an HTTPS IP address with a port; a domain name is not required. `fallbackUrl` optionally names a distinct HTTPS tunnel entry; both authorities are admitted explicitly. Keep the default loopback listener behind an independent HTTPS proxy or tunnel, or set `listenHost` to one concrete local interface IP and supply `tls: { "certFile": "/absolute/rescue-chain.pem", "keyFile": "/absolute/rescue-key.pem" }`. Wildcard listeners and non-loopback plaintext listeners are rejected. Native TLS files must be separate from ordinary managed roots; preflight checks readability and an owner-private key of at most 64 KiB. The receiving TLS listener validates the PEM pair; the operator verifies certificate coverage and browser trust. Native TLS loads its certificate at activation; use independent TLS termination when renewal must not restart the maintenance process.

The maintenance account opens the logs under `<stateRoot>/logs`. When replacing a service that logged as root, archive the old logs in private storage and give the account writable private log files before starting the new service. Treat the native launch URL as an administrator credential and exchange it for the browser cookie. Keep an operator channel available during a Gateway outage to obtain the current URL for first login, expiry and new origins. Main-system membership changes do not revoke independent authentication. Keep its token out of discovery and ordinary project access.

<a id="advertise-the-entry"></a>

## Advertise the entry

Optionally set `HGW_STEWARD_RESCUE_URLS` on the main Gateway to a JSON object mapping its compute-node UUIDs to HTTPS root strings or `{ "publicUrl": "https://192.0.2.10:19099/", "fallbackUrl": "https://node.rescue.example.test/" }` entries. Each primary and fallback origin is unique; credentials, query strings, fragments and path prefixes are rejected. Only an already-admitted administrator's steward project receives `rescueUrl` in account context. The existing `/?environments=1` page reuses that authorization to show direct and backup links, without starting or switching a managed Runtime; ordinary members receive neither destination.

Set `HGW_STEWARD_RESCUE_CONSOLE_URL` on the main Gateway. When upgrading, move the existing `consoleUrl` value out of the node map so a rollback can still read that map. Use `/console/` on that node’s primary HTTPS rescue origin. Administrators with access to that node’s steward project see **Open rescue console** in the environment chooser. Bookmark the direct URL for Gateway outages and use the independent rescue sign-in there.

Generate the static console with `node gateway/scripts/render-rescue-console.mjs INVENTORY.json NEW_DIRECTORY`. Keep this trusted operator file private. Its `machines` array supplies each computer's `name`, HTTPS root `url`, deployed `directory` and `routes`. Give each route a unique `id`, `title`, `address` and SSH argument arrays `standard` and `mac`. Use only published connection information. Never include passwords, private keys or tokens. For a Mac host alias, supply its independently verified SHA256 `fingerprint` and optional `macKnownHosts` path under `~/.ssh/`. Serve only `index.html`, apply the policy from `manifest.json` and retain both files for rollback. Rebuild after a directory change and verify the copied commands with host key checking enabled.

The existing space picker labels a configured destination as an independent entry and opens it in a separate tab without preparing or switching a managed Runtime. An unconfigured node keeps its managed maintenance entry. This discovery setting grants no rescue access and makes no availability claim from the main node heartbeat. Existing managed histories stay in their original runtime; the independent service owns separate local history.

Use the [three-computer example](../../../apps/cli/config/examples/steward-rescue/fleet.example.json) as one deployment manifest. Replace its reserved addresses, UUIDs, accounts and paths. Set `release` to the reviewed release identifier and build that revision's artifacts for each target platform; the label does not attest installed versions or health. Each node has a name, its main-system `nodeId`, and a `deployment` document using the fields above. Omit all node UUIDs for offline-only planning; partial or duplicate UUIDs are rejected.

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts ../apps/cli/config/examples/steward-rescue/fleet.example.json --fleet /absolute/maintenance.html
```

This command renders plans for every target platform and exclusively writes a credential-free, script-free HTML backup directory. It performs no target-host preflight, service installation or network activation. Each node plan includes the same `maintenance.html`; keep a local copy outside the main application. `gatewayDiscovery` derives the main-system address map from those same node records; publish only entries whose node has passed acceptance. The main environment page remains the everyday entry, and the saved directory remains an outage fallback, not a second workbench or control service.

<a id="verify-and-operate"></a>

## Verify and operate

Before changing an existing maintenance entry, verify in an isolated test deployment that the independent URL authenticates, a user terminal opens and closes, a direct model request completes, and local conversation history survives a controlled test-service restart while the main Gateway and database are unavailable. Do not stop production components to rehearse this check.

Ordinary releases and plugin changes must not replace the pinned rescue installation or its service configuration. Upgrade a rescue service only through an explicit node-specific maintenance operation. Keep the old managed maintenance Runtime until the operator approves its handover. Host power loss, operating-system failure, network failure and upstream model failure still need separate recovery arrangements; no local service can repair a powered-off computer.
