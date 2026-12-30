# Run an independent maintenance service on each computer

English | [中文](steward-rescue.zh.md)

## Summary

Use one independent Runtime per computer for everyday operations and recovery. The main site links to it when online. Bookmark the computer’s direct HTTPS address and keep its rescue credential separately. If the Gateway, PostgreSQL and ordinary Runtimes stop, open this address, sign in independently and continue the same conversation. Its history, tools and terminal live on the computer. Agent responses need an independent model connection.

During an outage, leave existing chat tabs open. If a new main-site page offers **Open recovery center**, choose it. If the site itself is unreachable, use your saved recovery address. If the directory is also down, open the saved `maintenance.html` file. Choose the **same computer**, try **Backup** if needed, check the address and enter that computer’s rescue key. Open the original conversation in the sidebar.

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
  "managementUrl": "https://gateway.example.test/",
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

Optional `managementUrl` adds **Independent operations** actions to the composer. Use the main site’s credential-free HTTPS root on a different hostname from both rescue addresses. The service never needs this URL to start. Choose **Add online diagnostics to draft** and sign in to the main site if prompted. The Gateway verifies this computer’s permissions and audits the request. Review the timestamp, counts and first affected Runtime ID before sending. **Open site administration** uses the normal administrator session and approvals.

<a id="configure-independent-access"></a>

## Configure independent access

Each rescue service connects directly to its upstream and keeps its own keys. Leave the main Gateway proxy out of this configuration. Add the Harness checkout as a workspace when needed. Files outside a workspace follow agent approval rules. Interactive terminals have the maintenance account’s operating system permissions.

Sign in to the computer’s HTTPS rescue page and open **Settings → Models → Add provider**. Enter the provider ID, base URL, protocol and API key. Use HTTPS or local loopback HTTP. Choose **Fetch available models**, select the models and confirm, or add IDs manually. Expand each model’s capacity controls to set the context window, output limit, image input and supported reasoning levels according to your upstream. Create the provider and select a model in a new conversation. The service adds a `rescue-` prefix to the provider ID. You can edit or delete each provider on this page. Changing the endpoint or protocol requires a new key. A fresh installation has no preselected provider. Terminals work without a model.

Have the host administrator review and register the generated launchd daemon or systemd unit, or the two Windows scheduled tasks. POSIX supervisors restart the process after exit. On Windows, register `<serviceName>.xml` under the exact `serviceName` at the Task Scheduler root, then register `<serviceName>-watchdog.xml` under the same maintenance account. Give that account permission to run the backend task. Stopping the launcher task requests shutdown of its Web process. The watchdog requests backend startup once a minute, including after a clean exit. The backend ignores a start while already running. Give the HTTPS proxy and tunnel their own supervision. Service installation and upgrades are separate operator actions.

Configure an independently operated HTTPS proxy or tunnel to the generated loopback listener. Preserve the external `Host`, forward WebSocket upgrades, add `Secure` to cookies on the HTTPS leg, and keep the backend port private; see [public deployment](public-deployments.md). Use a distinct origin for each computer, not several path prefixes on one origin. TLS, DNS, tunnel credentials and route activation are operator-provided deployment inputs.

`publicUrl` accepts an HTTPS IP address with a port; a domain name is not required. `fallbackUrl` optionally names a distinct HTTPS tunnel entry; both authorities are admitted explicitly. Keep the default loopback listener behind an independent HTTPS proxy or tunnel, or set `listenHost` to one concrete local interface IP and supply `tls: { "certFile": "/absolute/rescue-chain.pem", "keyFile": "/absolute/rescue-key.pem" }`. Wildcard listeners and non-loopback plaintext listeners are rejected. Native TLS files must be separate from ordinary managed roots; preflight checks readability and an owner-private key of at most 64 KiB. The receiving TLS listener validates the PEM pair; the operator verifies certificate coverage and browser trust. Native TLS loads its certificate at activation; use independent TLS termination when renewal must not restart the maintenance process.

On first start the independent service creates a random key in `<stateRoot>/home/rescue.key`. Keep it in an operator vault available without the main site. Only enter it at the verified node’s HTTPS sign-in page. The directory never takes a key. Each address issues its own browser cookie. Restarting the service preserves the key and conversations. Removing a main-site grant leaves this key valid. To rotate it, stop the independent service, move the key to private storage, restart and distribute the new key securely.

**Optional Admin access.** Set `managementUrl` to the exact HTTPS root that serves Admin. Map this computer’s UUID to its primary rescue address in [Gateway discovery](#advertise-the-entry). Verify the selected Gateway’s `principal-public.pem` in `HGW_PRINCIPAL_KEY_DIR` (default `<Gateway stateRoot>/principal-keys`). Copy only that public file to the independent service as `<stateRoot>/home/rescue-admin.pub`. Use a regular file writable only by its owner. The service checks it on each request. Remove that copy to disable online key access. Independent sign-in works without it.

This trusts that Gateway to approve key access for administrators who have both computer access and online maintenance access. In **Admin → Maintenance space → Rescue credentials**, check the computer and enter your main-site password to view or regenerate its key. Regeneration requires confirmation. Save the new key separately from the downloaded offline directory. Test a fresh sign-in at each address. To withdraw a known key, regenerate it even if you have already revoked online access.

Keep the native launch URL and `<stateRoot>/logs` private. When replacing a service that logged as root, archive the old logs and give the maintenance account writable private log files before starting the new service.

<a id="advertise-the-entry"></a>

## Advertise the entry

To publish the entry, set `HGW_STEWARD=on` and map each computer UUID in `HGW_STEWARD_RESCUE_URLS` to an HTTPS root or a pair such as `{ "publicUrl": "https://192.0.2.10:19099/", "fallbackUrl": "https://node.rescue.example.test/" }`. Each origin must be unique and contain no credentials, query, fragment or path prefix. The environment chooser (`/?environments=1`) shows links to active administrators with access to that computer and its maintenance grant.

An optional `HGW_STEWARD_RESCUE_CONSOLE_URL` points to `/console/` on one configured primary rescue origin. Keep it outside the node map for rollback. Authorized operators can bookmark this static list of computers as well as each direct address.

Generate the static console with `node gateway/scripts/render-rescue-console.mjs INVENTORY.json NEW_DIRECTORY`. Keep this trusted operator file private. Its `machines` array supplies each computer's `name`, HTTPS root `url`, deployed `directory` and `routes`. Give each route a unique `id`, `title`, `address` and SSH argument arrays `standard` and `mac`. Use only published connection information. Never include passwords, private keys or tokens. For a Mac host alias, supply its independently verified SHA256 `fingerprint` and optional `macKnownHosts` path under `~/.ssh/`. Serve only `index.html`, apply the policy from `manifest.json` and retain both files for rollback. Rebuild after a directory change and verify the copied commands with host key checking enabled.

The space picker opens the independent service in a separate tab. Unconfigured computers have no maintenance shortcut. An entry indicates configuration only. It gives no login rights and does not attest service health. Keep the direct address and its sign-in procedure accessible during outages.

Use the [three-computer example](../../../apps/cli/config/examples/steward-rescue/fleet.example.json) as one deployment manifest. Replace its reserved addresses, UUIDs, accounts and paths. Set `release` to the reviewed release identifier and build that revision's artifacts for each target platform; the label does not attest installed versions or health. Each node has a name, its main-system `nodeId`, and a `deployment` document using the fields above. Omit all node UUIDs for offline-only planning; partial or duplicate UUIDs are rejected.

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts ../apps/cli/config/examples/steward-rescue/fleet.example.json --fleet /absolute/maintenance.html
```

This command renders plans for every target platform and exclusively writes a credential-free, script-free HTML backup directory. It performs no target-host preflight, service installation or network activation. Each node plan includes the same `maintenance.html`; keep a local copy outside the main application. `gatewayDiscovery` derives the main-system address map from those same node records; publish only entries whose node has passed acceptance. The main environment page remains the everyday entry, and the saved directory remains an outage fallback, not a second workbench or control service.

Use the same manifest to generate two static pages in a new directory. Give the recovery center its own HTTPS origin. Anyone who can reach the directory can see computer names and primary URLs. Review them before publication. Keep the manifest, command output and offline copy with backup addresses private.

```sh
pnpm --dir gateway exec tsx --tsconfig tsconfig.run.json scripts/steward-rescue.ts /absolute/fleet.json --portal https://recovery.example.test/ /absolute/new-pages
```

Run the [recovery directory](../../../gateway/deploy/rescue.Caddyfile) and the [main-site proxy](../../../gateway/deploy/gateway-edge.Caddyfile) as separate services with `caddy run --config FILE --adapter caddyfile`. Set `HGW_RESCUE_PAGES` in each service to its own local directory. Copy only `index.html` to the directory service and `unavailable.html` to the main-site proxy. Set separate loopback ports for `HGW_PORTAL_PORT` and `HGW_EDGE_PORT`. Set `HGW_PORT` on the proxy to the local Gateway port. Point the two HTTPS tunnels at their respective loopback ports and supervise them outside the Gateway.

The proxy returns a 503 page for new HTML document navigations when it cannot reach the Gateway. The recovery link opens a new tab only on click. API calls, live Gateway responses and existing tabs keep their normal behavior. The directory checks each primary `GET /rescue/status` without cookies on load and on **Check again**. A response confirms reachability only.

Give `fallbackUrl` a route to the same Runtime through an independently managed network, such as a private operations VPN. Two names behind the same tunnel still fail together. Keep the backup address, certificate trust and access instructions available offline.

<a id="verify-and-operate"></a>

## Verify and operate

Before cutover, start a conversation through the published entry in an isolated deployment. Stop that test Gateway, its database and all ordinary Runtimes. In a clean browser check that the direct URL requires a rescue credential. Sign in, reopen the original conversation, verify a model reply uses its context and test the terminal. Restart only the independent service and check both turns again.

Stop the test main-site proxy, directory and primary rescue route. From another network, open the saved backup link in a clean browser and resume the same conversation. Another computer has its own history.

Plan the retirement of the previous managed Runtime separately. Its historical conversations stay in their original storage and are not imported automatically. Protect the independent installation from ordinary releases and plugin changes. Power, operating system, network and model outages need separate contingency plans.
