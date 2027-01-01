---
description: "The administrator-facing guide to the Admin console: what every page is for, the design intent behind it, its business rules, and the situations where you use it."
---

# Admin console user guide

English | [中文](README.zh.md)

## Summary

The Admin console is the web back office where organization administrators run the whole CoHarness deployment; sign in and open `/admin` in the browser to reach it. Here you manage accounts and permissions, projects and members, models and pricing, usage and quotas; you handle live resources such as documents, archives, terminals, and desktops; and you perform operations work such as computer enrollment, backup and restore, and upgrades. This guide is written for administrators who carry out day-to-day management and assumes no technical background: each page explains what it does, why it is designed that way, exactly what you can do on it, when to use it, and what to watch out for.

## Contents

- [Get oriented](#orientation)
- [Users](#users)
- [Projects](#projects)
- [Models](#models)
- [Usage](#usage)
- [Documents](#documents)
- [Archives](#archives)
- [Terminals](#terminals)
- [SSH](#ssh)
- [Desktops](#desktops)
- [Remote desktops](#remote-desktops)
- [Plugins](#plugins)
- [Maintenance space](#steward)
- [Webhook](#webhooks)
- [Deployment](#deployment)
- [Audit](#audit)
- [Disaster recovery review](#governance-recovery)
- [Common administration scenarios](#scenarios)

<a id="orientation"></a>

## Get oriented

Spend a few minutes learning the shape of the Admin console and the thinking behind it. Every page follows the same set of rules; once you understand them, every prompt you meet explains itself.

### Who can enter, and how

Only accounts with the administrator role in normal standing can use the console. The first start of a deployment creates an initial administrator account, and its password must be changed at first sign-in. After signing in to the gateway with an administrator account, add `/admin` to the browser address to open the console home page (user management). If an administrator is demoted to a regular user, his open admin pages and his submitted but unfinished operations are refused immediately — there is no need to wait for him to sign out.

### The layout

The left sidebar is the feature navigation, ordered by frequency of use: users, projects, plugins, models, and usage come first; documents, archives, terminals, SSH, deployment, the maintenance space, webhooks, desktops, remote desktops, and audit follow. The bottom of the sidebar switches between Chinese and English and signs out. On phones the navigation collapses to the bottom: the first five common features stay visible and the rest fold into "More".

![Admin console tour: from Users through Projects, Models, and Usage](https://jsjm1986.github.io/CoHarness/assets/admin-tour.gif)

### Multi-computer management

An organization can enroll several computers (macOS, Linux, Windows) into one deployment: one acts as the primary entry that manages the rest, and the others connect through an agent service running on each machine. In multi-computer mode a computer selector appears at the top of the page so you can choose which computer you are managing; switching computers keeps the current page, its filters, and your unsaved input. Accounts, projects, and models are organization-wide settings shared by every computer, while terminals, plugins, and Runtimes belong to one specific computer. Each project is fixed to its owning computer, and members work on the computer that owns it. When no other computer is enrolled, the console manages only the local machine and shows no selector.

### Read the design intent

Many of the console's prompts and workflows look cumbersome at first, but each one corresponds to a deliberate decision that protects the organization's data and accounts. Understand the following principles and most messages explain themselves.

**Denied by default, granted explicitly.** Capabilities such as terminals, SSH, desktops, plugin management, memory writing, and the maintenance space are all absent from a new account. Administrators grant them one at a time, per person and per project. Anything an account can do is therefore the result of a deliberate decision, never a relaxed default.

**Double gates.** Using a capability inside a project space usually needs two grants at once: the user's own qualification (granted on the user detail page) and the project's grant (managed on the project detail page or the resource's page). Using SSH in a project additionally requires the SSH target to be shared with that project. Remove any one link and access breaks at once.

**Permissions re-verified in real time.** The system does not cache decisions like "who is an administrator" or "who is qualified"; it re-checks before every operation. When you revoke a qualification, disable an account, or demote an administrator, the effect is immediate, and running sessions are asked to re-verify.

**Version conflict protection.** Almost every configuration carries a revision number. If you and someone else edit the same configuration at the same time, the first save wins and the second is refused with "settings have changed". Your input is not lost: refresh, review the latest state, and decide whether to submit again. This stops two administrators from silently overwriting each other.

**Never hide an uncertain outcome.** A dropped network or a service restart can leave the result of an operation unconfirmed. The console never pretends success, and never quietly retries in a way that could duplicate an effect (such as creating a user twice or issuing two enrollment codes); it tells you plainly "the outcome is unconfirmed, refresh and review". When you see such a message, refresh the page to learn the actual state before deciding whether to act again.

**Alerts never block.** Usage quotas raise alerts at 80% and 100% but never cut off model calls. Quotas are a management tool, not a gate: business continuity comes first, and settling up afterwards belongs to the usage and audit pages.

**Everything is audited.** Administrative operations, sign-in authentication, model denials, maintenance-channel operations, and failed requests are all written to the audit log with the actor, the time, the source IP, and the subject. Any question of "who touched what" has its answer on the audit page.

**Administrators have boundaries too.** The console can list and close other people's terminals but cannot show their contents; it manages document metadata and ownership but cannot show document content; it manages the state of archived conversations, but reading their content needs per-item authority. Administrative power is not the power to peek — that is deliberate.

**Credentials only go in, never out.** Secrets such as passwords, keys, and enrollment codes are never displayed in full once saved. SSH uses a credential reference instead of a stored password; a blank webhook signing secret means no rotation; a computer enrollment code is shown once at issuance and cannot be recovered after the window closes — it can only be reissued.

**Dangerous operations carry insurance.** Irreversible or wide-reaching operations — deleting a user, purging, clearing a desktop, restoring a backup, applying node configuration — ask for confirmation and state their consequences first. System-level migrations and restores do not run inside the web process; an independent applier performs them inside a maintenance window, with rollback available on failure.

<a id="users"></a>

## Users

Users is the console's home page, and most day-to-day administration starts here.

### The user list

The list shows each account's username, role, Auto review qualification, account state, instance state, and port. You can start, stop, and restart instances directly here, or open the detail page for finer management.

**New user** asks for a username, an initial password, and a role; the display name is optional. The username is the sign-in name and cannot be changed after creation — choose it carefully. A new account has no capability qualifications at all; grant what it needs on the detail page.

![Creating a user: username, initial password, and role](https://jsjm1986.github.io/CoHarness/assets/admin-user-create.gif)

**Edit user** changes the display name, the role, and the Auto review qualification. Auto review is a session permission mode: a qualified account may choose in a session to let the agent act automatically with fewer step-by-step confirmations. Granting the qualification does not switch it on, nor does it change the default permissions of any existing or new session; the user still has to opt in during the session.

**Reset password** replaces the sign-in password immediately — use it when an employee forgets the password or it may have leaked.

**Disable** stops the account from signing in while keeping every piece of data and every grant record; use it for leave or temporary freezes. **Delete** is irreversible: it immediately revokes sign-in, stops the instance, and removes project memberships; audit, usage, collaborative sessions, and local history are kept, and the username cannot be reused. Use delete when an employee leaves — but transfer ownership of his documents first (see [Documents](#documents)).

### The user detail page

Open a user to manage every aspect of the account, organized into sections.

![The user detail page: instance, qualifications, model overrides, memberships, and quota](https://jsjm1986.github.io/CoHarness/assets/admin-user-detail.gif)

The **account and instance** section shows the username, display name, Auto review qualification, instance and port, and host directory, and offers edit, password reset, disable, and delete.

The **capability qualifications** section manages six qualifications one at a time, all denied by default:

- **SSH**: access files and execute commands on remote SSH targets.
- **Terminal**: open interactive terminals in the personal space.
- **Desktop**: request interactive desktop grants. Note the qualification does not replace the user's in-session confirmation of specific desktop operations.
- **Plugin management**: enable, install, and remove plugins in the personal space.
- **Memory writing**: let agents save, change, and delete shared project memory in projects that enable it. Members can always read project memory; private conversations stay read-only.
- **Maintenance space** controls [online maintenance access](#steward) for active administrators. Independent sign-in requires a rescue credential.

A grant takes effect immediately; revoking one is equally immediate, and running sessions are notified to re-verify. If a row shows "grant ineffective", the grant record still exists but the user no longer meets a precondition (for example his computer access was removed); you can clear the stale row.

The **model access** section manages this user's per-model overrides. Role defaults (allowed for administrators by default, allowed for regular users by default) are maintained centrally on the [Models](#models) page; this page only handles "this person is special". For example, regular users may be denied an expensive model by default while a senior employee is allowed it individually. Each row shows the role default, this user's override, and the effective result; overrides take effect immediately.

The **project memberships** section lists every project the user belongs to, with the directory permission (read-write or read-only), and can add the user to a project or remove him. After removal his private sessions in that project are kept but no longer accessible. Note the administrator role has implicit full access to every project; adding membership rows for an administrator only records explicit grants for audit and the member list.

The **quota** section manages the user's monthly token quota and company cost quota (in CNY), with three modes: inherit the role, unlimited, or custom. Quotas are tallied per calendar month, raising alerts at 80% and 100% without blocking calls. Inherit means following the monthly quota configured for the role on the [Usage](#usage) page.

The **Runtimes and computers** section manages two related things. The first is **computer access**: in a multi-computer deployment a user can only work on computers he is granted, and joining a project also requires access to the computer that owns it. The second is **Runtime allocation**: a Runtime is the user's working environment on one computer, and sessions and plugin settings belong to a specific Runtime. You can allocate a Runtime for the user on a computer and start, stop, restart, or retire it. Retirement stops the Runtime and releases its quota; personal documents and existing files are kept. Quotas come in two levels — total and per-computer — with organization defaults, and you can set an independent quota for this user.

### Typical scenarios

Onboarding a new employee: create the user → grant the qualifications he needs on the detail page (usually terminal and plugin management) → add him to the relevant projects with directory permissions → in a multi-computer deployment confirm he has access to the project-owning computer. Model access and quotas inherit the role defaults and usually need no individual setup.

Offboarding an employee: transfer ownership of his personal documents to the person taking over (see [Documents](#documents)), then delete the user. Audit, usage, and historical sessions are all kept for later review.

Troubleshooting "a user says some feature does not work": check in order — is the capability qualification granted on the user detail page? If it is a project space, is the project grant enabled on the project detail page? In a multi-computer deployment, does he have access to this computer? (For SSH, also check the target is shared with the project.)

<a id="projects"></a>

## Projects

A project is the workspace where a team collaborates, with members working alongside agents in the project directory.

### The project list

The list shows admin-initiated and user-initiated projects together, can filter by origin, shows the member count of each project, and opens them directly.

**New project** offers two directory modes. "Default directory" has the Gateway create a fresh directory with the same name under the managed project root; "existing directory" registers a directory that already exists on the host. Registering an existing directory is strictly validated: it must be an absolute path, inside an allowed project root, must not overlap a registered project, must not be a system data or credential directory, and the Gateway must be able to reach it. Project names are unique within the organization; a project can be renamed later on its detail page, and renaming affects neither the path nor member permissions.

### The project detail page

The detail page shows the project's origin (admin-initiated or user-initiated), owner, creator, and member count, and manages it in sections.

![The project detail page: members and directory permissions](https://jsjm1986.github.io/CoHarness/assets/admin-project-detail.gif)

**Project configuration ownership** is an important design to understand: business configuration such as the project Provider, runtime policy, and interface theme is managed by the project settings panel in the user frontend; the console only shows server resources and the currently effective summary. When an administrator needs to change those settings, he switches to the project in the user frontend and opens "Project settings". This split keeps the management surface members see consistent with the one administrators see, avoiding two competing configuration entrances. The section also shows the shared runtime state, and administrators can start, stop, and restart the project instance; stopping affects every online member of the project and interrupts running work, which the page states clearly.

The **project usage** section shows monthly calls, total tokens, company cost, and metering status, broken down into input, output, cache reads, and cache writes. The metering status flags how many calls are missing metering, which helps spot trouble in the metering pipeline. "Configure quota" sets project-level quotas: inherit the regular member quota or set independent token and cost limits — again alerts only, never blocking.

The **member contributions** section shows each member's call contribution inside the project. These statistics support activity analysis only and are never double-counted toward project billing or member quotas; early calls without an identity marker stay "unattributed" instead of being forced onto someone.

The **project model access** section manages which organization models the project can use. Two modes exist: automatically grant every available organization model (new models become usable by the project as soon as they are listed), or grant only explicitly selected models. Project grants layer on top of role defaults and personal overrides — a member can ultimately use a model only when the role or an override allows it and the project grants it as well.

The **member permissions** section lists every assignable user and sets a directory permission for each: none, read-only, or read-write. Read-only members can view project content but not modify it. Note directory permission and capability qualifications are separate lines: read-write access does not imply terminal use, which still needs the qualification and the project grant.

**Delete project** removes only the authorization record; the project directory and files on the host are not deleted. Use it to disband a team or retire a collaboration space; the directory itself is handled separately on the host.

### Typical scenarios

Starting a project: create the project (choosing the directory mode) → add members in the member permissions section with read-write or read-only → confirm the needed models are granted in project model access → ask members to finish business configuration in the user frontend's project settings.

Controlling project cost: review the cost composition by month in project usage (watch the cache read/write share), set an independent cost quota for the project, and when alerts appear talk to members about usage instead of relying on the system to cut anything off.

<a id="models"></a>

## Models

The models page manages the organization's model assets in one place: which models exist, who may use them, and how they are priced.

### Three views

The page has three views. **Organization models** shows the complete model catalog; **access and pricing** configures the switch, role defaults, and unit prices model by model; **personal registrations** is the audit stream of employees' bring-your-own-key (BYOK) registrations.

![Model governance: per-model switches, role defaults, and user overrides in Access and pricing](https://jsjm1986.github.io/CoHarness/assets/admin-models.gif)

### Identity versus operation

The key design of the models page: the identity of providers and models (what they are called, which service they connect to, the API keys) is maintained centrally in the organization model configuration, provider identifiers must start with `org-`, and keys are stored encrypted — they only go in, never out. The models page manages only operation: enabled or disabled, whether each role is allowed by default, and the four unit prices (input, output, cache read, cache write, in CNY per million tokens). This separation keeps asset inventory and price adjustments independent of each other, and keeps keys out of the admin surface.

If editing the governance settings reports "the model changed", someone else saved in the meantime and your edits were not saved — that is the version conflict protection at work. Cancel, reopen the editor, and review the latest settings.

### The layered permission model

Whether a user can ultimately use a model is decided by three layers together: the model itself is enabled; the role default (configured separately for administrators and regular users) or a personal override allows it; and, in a project space, the project grants the model as well. The models page configures the role defaults, and its "User overrides" selector in the top right can inspect and adjust one user's per-model overrides directly; the same overrides can also be managed on the [Users](#users) detail page — both surfaces edit the same records. Project grants live on the [Projects](#projects) detail page.

### Personal registrations

Employees can freely add their own providers and models (their own keys) in personal runtimes; the organization neither approves nor restricts them. This view only records registration changes — who added, modified, or deleted which provider or model and when — for auditing when needed. It filters by user, provider, model, action, and date range.

### The digest model

At the bottom of the page you can choose the model used by the project progress digest feature. Unset, one is picked automatically in routing order; usually no action is needed.

### Typical scenarios

Listing a new model: add the provider and the model identity in the organization model configuration first, then enable it in access and pricing with role defaults and unit prices. Projects in auto-grant mode can use the new model immediately.

Controlling cost: turn off the regular-user default for expensive models and open them per person through overrides; set unit prices that match your budget so cost statistics on the usage page stay accurate.

<a id="usage"></a>

## Usage

The usage page answers two questions: how much model resource everyone used this month, and how quotas are holding up.

### Two measures

The monthly summary at the top deliberately separates two measures. **Personal calls, personal tokens, and personal company cost** drive quotas and billing — the "who accounts for usage" measure. **Project tokens and project company cost** support activity analysis — the "which project is consuming" measure. The same project call is never added into both measures. A further column, "unattributed project tokens", records historical calls without an identity marker; the system chooses to show them honestly instead of forcing an allocation.

### The per-user table

The table lists each user's monthly usage, project contribution, pricing configuration, and metering-and-quota state. The contribution column is again analysis-only and never counts toward the personal quota. Deleted users' history is kept as "archived history", separate from personal billing.

![The usage page: monthly overview and the per-user table](https://jsjm1986.github.io/CoHarness/assets/admin-usage.gif)

### Metering health

This panel monitors the quality of the metering pipeline itself: how many calls are missing metering, how many project calls have no attribution, how many calls have no configured price, how many historical calls have unknown pricing, and the maximum reporting lag. The design intent is to put metering problems in plain sight — the credibility of the bill depends on keeping these numbers low. Growing missing metering usually means the runtime reporting or the intake service needs attention.

### Configure quota

"Configure quota" sets monthly token and cost quotas for a role default (administrator or regular user) or a specific user, with the modes inherit, unlimited, or custom. Once more: alerts fire at 80% and 100% and never block calls.

### Typical scenarios

End-of-month accounting: pick the month, check the summary measures against expectations, then inspect the metering health panel. If calls are missing prices, fill in the unit prices on the [Models](#models) page so cost statistics are accurate.

Receiving a quota alert: the alert itself does not affect usage. Open the user's detail page to read the usage composition, judge whether it is normal business growth or abnormal consumption, and then decide between raising the quota and discussing usage.

<a id="documents"></a>

## Documents

The documents page manages organization-wide document metadata, ownership, and lifecycle. Note the privacy boundary: file content is only visible inside an authorized scope — the console can neither show nor read document content.

### Catalog and filters

The catalog searches by file name or ID and filters by scope (personal or project), project, owner, and state. The header summarizes active documents, the trash, personal and project document counts, and failures in the last 24 hours; rising failures point at the storage layer.

### State transitions

Document state moves from active to trash to purged. Trashing is recoverable; trashed documents are purged automatically when the retention period expires, or manually before that. Purging is unrecoverable, asks for confirmation, and trashing, restoring, purging, and ownership transfers are all written to the audit log.

### Details and ownership

A document's detail shows its catalog ID, file ID, lineage root, copy records, and complete operation history (what happened, who did it, when). **Transfer ownership** hands the document to another user — the standard handover step when someone leaves. Copy lineage tracks copies of a document across scopes, so you can trace where the same content lives.

### Typical scenarios

Offboarding handover: filter active documents by the departing owner and transfer them one by one or in batch to the successor before deleting the account.

Periodic cleanup: filter the trash, confirm nothing needs restoring, and purge in batch; inspect records in the "file missing" state, which point at storage-layer anomalies.

<a id="archives"></a>

## Archives

The archives page manages archived personal and project conversations across the organization — the place to recover mistaken deletions and control the size of historical data.

### Three states

Records are managed under three tabs: archived, trash, and purged. A conversation enters archived when archived; deleting moves it to the trash, from which it can be restored; trash records are purged automatically after the retention period (30 days by default), or manually before that. Once purged, the content and historical reviews cannot be recovered.

### Sync states

Archive operations need confirmation from the instance that owns the conversation. The list's sync column shows each record's state: ready, pending (waiting for the instance), the instance unresponsive for a long time, the operation unfinished, or the instance temporarily unavailable. When an instance stays unreachable, you can choose "settle" and let the server finish directly — a fallback meant for broken instances or offline computers, not for use while the instance is healthy.

### Viewing and export

An archive's detail shows its ownership, project or workspace, creator, message and event counts, and the content item by item. Export saves the conversation as a file for compliance retention or external analysis.

![Viewing an archived conversation: from the archive list into the itemized detail](https://jsjm1986.github.io/CoHarness/assets/admin-archives.gif)

### Cleaning up empty drafts

The empty-draft tool scans sessions with no visible content for over an hour and can batch-trash them after a preview. Drafts being edited, drafts that already have content, and drafts updated since the preview are skipped automatically — nothing is cleaned by mistake.

### Typical scenarios

Recovering a mistaken deletion: find the conversation in the trash tab, confirm, and restore it; past the retention period there is no recovery, so export important conversations before purging.

Periodic governance: review the trash volume monthly, confirm, and purge in batch; use the empty-draft tool to clean the many empty sessions trial-and-error produces.

<a id="terminals"></a>

## Terminals

The terminals page does two things: manage terminal qualifications, and view and close terminal processes retained on the current node.

### Qualifications and the boundary

Terminal qualifications are managed on the user detail page (personal space) and on this page (project grant) respectively; a project space requires the user qualification, the project grant, and writable membership all at once. The privacy boundary bears repeating: only the creator can read and write a terminal — administrators cannot see its content, only list and close it.

### The process inventory

After choosing a scope (user or project), the page lists that scope's terminal processes on the current node: the terminal identifier, its session, creator, and state (starting, running, exited, failed, cleaning up). Reading the inventory of a stopped instance does not start it. Closing terminates the terminal and the process behind it, interrupting running commands, and asks for confirmation first. Note that hiding or closing a browser tab does not end a terminal process, which is why cleanup has to happen here explicitly.

### Typical scenarios

A user reports "my terminal is stuck" or an instance consumes abnormal resources: find the terminal by scope, confirm, and close it. If cleanup was not confirmed, the page asks you to read the inventory again and retry; "retry cleanup" exists for a further attempt after failure.

<a id="ssh"></a>

## SSH

The SSH page registers the organization's managed remote execution targets, letting qualified accounts mount remote environments inside managed runtimes.

### Connection targets

Registering a target takes: a display name unique in the organization; the deployment-owned OpenSSH host alias (the alias already carries its user, key, and known-hosts configuration); an optional password credential reference (the credential name, never the password); the absolute paths of the remote Node executable and the helper entry; and the SHA-256 digest of the helper package. A mismatched digest refuses the connection, which guarantees the helper running remotely is exactly the one verified at registration. The PTC bootstrap path and digest must be entered together. The form validates every field, and each error message states the exact rule.

Targets can be enabled, disabled, edited, or deleted. Deleting also removes every project share; connections already mounted are severed as the access invalidation propagates.

### Project sharing and the qualification chain

Registering a target is only the first step. A project runtime can resolve a target only after it is **shared** with the project, and each executing user still needs an independent SSH qualification. The full chain is: the target is registered and enabled → shared with the project → the user holds the SSH qualification → the project holds the SSH grant. Missing any link makes it unusable — defense in depth by design.

### Typical scenarios

Onboarding a build server: configure the OpenSSH alias and install the helper on the host first, record the helper digest; register the target on the SSH page; share it with the projects that need it; grant SSH qualifications to the executing users.

<a id="desktops"></a>

## Desktops

The desktops page supervises the use of interactive desktops. An interactive desktop is an exclusive resource: only one holder at a time, with further requests queued.

### Resources and grants

The list shows each desktop resource's node, state (available or unavailable), fencing sequence, and update time. Its detail shows current grants (holder, runtime, heartbeat, acquisition time) and the FIFO queue (position, queue time). The fencing sequence is a sequencing mechanism that prevents a lost-contact holder from causing harm when it reappears; day to day you only need to know it increases as grants change hands.

### Revoking and clearing

**Revoke** is the normal reclaim: the grant enters a stop flow in which the holder must confirm within a deadline that input has drained, and then releases. **Clear** is for lost-contact recovery: when a desktop is unavailable and the holder cannot confirm, it force-releases the grant, restores availability, and promotes the head of the queue automatically. Both are written to the audit log. Prefer revoke; clear only after lost contact is confirmed.

### Typical scenarios

A user reports "I cannot get a desktop": open the detail — if someone has held it long with a healthy heartbeat, contact the holder or revoke; if the heartbeat has stopped and the state is unavailable, the holder is lost — clear it to restore availability.

<a id="remote-desktops"></a>

## Remote desktops

The remote desktops page configures VNC connection endpoints and grants users direct connections from the workbench — suited to work that needs a graphical interface, such as design tools or desktop software testing.

### Endpoints

Adding an endpoint takes the node identifier (the target name users see), the VNC host and port; multi-desktop targets also name the desktop. An endpoint is only connection information: confirm the target machine already has a graphical desktop and a VNC service before use — a server without a GUI cannot share its screen. You can configure a sign-in username and a password reference for managed password-free access: the password lives in the server-side credential store and users never type it.

### Grants

With endpoints in place, issue grants per user in two levels: **view only** (no keyboard or mouse control) and **control**. Grants can change level or be revoked, and revocation takes effect immediately. Connections, grant changes, and consent events are all recorded in the page's audit area.

### Typical scenarios

Giving a designer the Mac mini desktop: set up screen sharing (VNC) on the Mac mini, add the endpoint on the remote desktops page with managed password-free access, and issue the designer a control grant. The audit area can later verify who connected and when.

<a id="plugins"></a>

## Plugins

The plugins page manages the plugins running in each space (personal or project): browse, install, enable and disable, configure, and uninstall.

### Managing by space

First choose the target — a user's personal runtime or a project's shared runtime — then enter that space's plugin management. Plugins are installed inside a specific Runtime, so in a multi-computer deployment keep the selected computer in mind as well. The page also offers a cross-space inventory showing what every space has installed and how it is running — useful for a global stocktake.

### Installing and switching

Adding a plugin supports three sources: an npm package name, a GitHub repository address, or a local directory path; the install source can be the default registry, the npm official registry, the mainland China mirror, or a custom internal registry. The page carries an explicit install guide and safety notice: plugins run on the machine with the runtime's permissions, and an untrusted plugin can damage the system or leak data — install only what you trust. Installed plugins do not yet upgrade automatically; uninstall and reinstall the new version instead.

Each plugin can be enabled or disabled as a whole, and a package containing several components can also be managed per component in its detail. Enablement changes take effect at the next start. The composition matrix view shows how plugins compose across entry layers, for understanding complex compositions.

### The double gate in project spaces

Managing plugins in a project space requires both the user's plugin-management qualification and the project's plugin-management grant; a personal space requires only the user qualification. The grant does not replace the plugin's own management constraints or runtime confirmations.

### Typical scenarios

Installing a plugin for a project team: choose the project runtime, follow the guide to enter the package name or address and pick the install source, then enable it after installation and verify the state shows "running". When a component misbehaves, expand the detail to read its failure reason.

<a id="steward"></a>

## Maintenance space

Use the same conversation for daily maintenance and recovery. Open the computer’s independent entry from the environment chooser, sign in with its rescue credential and bookmark its direct address. The page shows whether an address is configured. Check availability by opening it.

### The admission rules

The main site checks active organization administrator status, access to the computer and its maintenance grant. Revoking any of them blocks new diagnostic requests. Other administration pages retain their own rules. Independent credentials are issued and revoked separately on the computer.

Under **Rescue credentials**, check the computer name before opening its direct or backup entry. **Download offline directory** saves only the addresses. Store it where you can reach it during an outage. **Local only** requires [setup on this computer](../../../docs/user/guide/steward-rescue.md#configure-independent-access). **Status unknown** means the browser could not check the independent service. Try a direct link.

Choose **View key** and verify your main-site password. Copy the key into a vault you can open offline. The page hides it after 30 seconds or when you leave. The clipboard retains your copy. **Regenerate** also requires confirmation. Share the replacement securely with the remaining operators. The old key and login cookies stop working for new requests. Existing connections and running tasks can continue.

### Check plugin failures without changing anything

If online management is configured, choose **Independent operations → Add online diagnostics to draft** in the conversation. Sign in to the main site if prompted. Review the report time, failure counts, restart notices and the first affected Runtime ID. Add a question such as “Which logs should I check first?” and send the draft.

A running space can have a failed plugin. An older report cannot explain a later failure by itself. Requesting the summary changes no settings and starts no services.

If Steward is unavailable or you want to inspect the details yourself, open **Plugins → Spaces overview**, select **Needs attention only** and expand the space. **Refresh** checks again without starting the service.

If Steward reports **Startup on hold**, ask which settings changed and whether the space is still serving work. Check the change before allowing another start. In **Plugins → Spaces overview**, a stopped space whose files match the saved settings offers **Allow one retry on next start**. This only permits the next start. It leaves the space stopped. If it fails again before readiness, review the new result.

### Constraints inside the space

Online operations retain their existing approvals and audit trail. The computer keeps the independent conversation locally. Its rescue credential alone cannot authorize Gateway database writes.

### Typical scenarios

If the Gateway becomes unavailable, use the bookmarked address. Sign in independently, reopen the same conversation and use the local terminal to check the service logs. A previously saved report shows only the state at its timestamp. Request a fresh report after recovery.

<a id="webhooks"></a>

## Webhook

The webhook page connects event pushes from external providers (such as code hosting platforms) so that events automatically create sessions in a bound runtime.

### Endpoints

Registering an endpoint takes: a display name; a source identifier (written into the session source, such as a github organization name); a signing secret (it only goes in, never out — leaving it blank while editing means no rotation); three filters for events, actions, and repositories (blank means no filtering); session title and prompt templates (supporting placeholders like `{{delivery.id}}` and `{{event.name}}`); the workspace path; the execution account (sessions created by deliveries belong to it); and the target runtime. New-session visibility can be project-visible or private to the execution account.

A delivery is dispatched only after signature verification, structured filtering, and persistent deduplication: a renumbered delivery with an identical body is folded into the original receipt within the replay window, preventing duplicate execution. The intake limit caps new deliveries per window so an event storm cannot flood the runtime. An idle-collected target runtime can wake automatically; manually stopped, disabled, or maintenance-mode runtimes receive no dispatches.

### Deliveries and redispatch

Each endpoint's delivery records keep the delivery identifier, the configuration revision, and the outcome (accepted, ignored, rejected, dispatching). Settled deliveries can be redispatched by an administrator, to execute them again after a fix.

### Typical scenarios

Automatic review on push: register an endpoint with the event filter `push` and the repository filter `owner/repo`, write the review instructions in the prompt template, and choose the project runtime and execution account. Pushes then create review sessions automatically; failed or missed deliveries are redispatched from the records.

<a id="deployment"></a>

## Deployment

The deployment page is the operations hub, covering cluster state, the maintenance window, backup and restore, computer enrollment, public access, node configuration, and performance diagnostics. Operations on this page reach furthest — read this section fully before acting.

### Cluster state and the maintenance window

The header shows the cluster's current mode (serving, maintenance window, or restore incomplete), the write epoch, and the release versions each node has reported. The write epoch is a safety sequence number: it advances when a restore completes, so old processes started before the restore stop writing automatically and old and new data never mix.

The **maintenance window** is the required step before running a database migration or restore. Entering it asks for a maintenance reason (recorded in the operation ledger); while inside, the system refuses change requests with "in maintenance". Before leaving, the page requires every writer to quiesce: instances stopped, node heartbeats fresh, the maintenance epoch acknowledged, and in-flight writers at zero. The node maintenance area shows these indicators per computer, and administrators can drain a node (stop it from accepting new work while existing work finishes), bring it back online, or mark it offline.

### Database migrations

Migrations do not run inside the web process; an independent applier runs them inside the maintenance window. The page shows the current migration version, the applied count, and the pending list, and detects whether applied migrations match the packaged files — when a mismatch is reported, verify the release content before continuing rather than forcing ahead.

### Backup and restore

A backup record carries the migration version, write epoch, and managed-file manifest of its dump, and supports backing up immediately and verifying entries one by one. Restores are likewise executed by the independent applier: it fully preserves current data first, then restores the chosen backup; incompatible storage locations are refused. After the restore the write epoch advances, and old processes must restart. "View backup configuration" compares the node configuration inside a backup with the currently effective values — review only; to adopt anything, save and apply it explicitly in node configuration. Credential contents are never shown.

### The operation ledger

Every deployment operation (entering and leaving maintenance, backups, restores, node drains) is recorded in the operation ledger with its kind, node, finish time, and error. When a restore is incomplete, this ledger is the first place to investigate.

### Deployment mode

The deployment mode area switches between single-computer and multi-computer. With multi-computer off, each entry uses only local resources; with it on, the primary entry aggregates authorized enrolled computers. Before switching off, each attached computer has to detach one at a time, and the page lists how many still need attention. A computer quarantined by disaster recovery cannot become the primary. The "connect to primary" wizard helps a deployed computer finish its enrollment setup: enter the center address and the one-time enrollment code, verify the local identity, and start the agent service. The agent service must be installed beforehand by the operator — the wizard neither installs software nor distributes database credentials.

### Computer access

In multi-computer mode this area manages the organization's computers: add a computer (pre-registering it first), issue one-time enrollment codes, reissue, revoke access, and remove computers. An enrollment code is shown once at issuance — masked, copied only by an explicit action, unrecoverable after closing; losing it means reissuing, and reissuing invalidates the previous code and credential. Before a computer is removed the system checks its associations one by one: a computer with running work, projects, Runtimes, backups, or other associations cannot be removed, and the page names the exact category blocking it.

### Public access

Public access is served by a cloudflared process on this node; the tunnel stops when the gateway stops. When cloudflared is missing, one click installs it (downloading a pinned release and verifying its digest), or install it yourself and refresh. Two modes exist: a **quick link** starts in one click with a random address that changes on every start — suited to demos, trials, and temporary sharing; a **fixed domain** uses your own domain hosted on Cloudflare with a permanent address — suited to long-term team access, and needs an API token with Tunnel and DNS edit permissions (stored encrypted; leave blank afterwards). Either way the page warns: anyone holding the link reaches the gateway sign-in page, so share it only with team members who need access. Clearing the configuration stops the tunnel, tries to delete the cloud-side tunnel and DNS records, and removes the encrypted credentials stored on this node.

### Node configuration

This area manages the current node's listen addresses, managed directories, credential locations, instance lifecycle, and resource settings. It is designed in two stages: **save** only stores the pending configuration without touching the running service; **apply and restart** has the independent applier verify the maintenance state, ports, database, and data directories before restarting the node so the configuration takes effect. Enter the maintenance window and stop all instances before applying, and configure the external entrance before changing public addresses or ports. On failure the applier tries to restore the previous working configuration, keeping the failure evidence for diagnosis. When the web UI is unreachable, local command-line tools can read state and recover configuration — the page gives the exact commands.

### Performance diagnostics

The performance panel is collapsed by default (to keep page loads cheap); expanding it shows live cumulative metrics for the selected computer: HTTP latency distribution, event-loop utilization, cross-computer connection-pool reuse, passthrough hit rates, remote asset cache hit rates, database pool occupancy, free disk space, clock offsets against other computers, and browser-side samples of page mounts and session operations. When investigating "the system got slow", look here first — at the latency percentiles, pool queues, and disk space in particular.

### Resource admission

In **Deployment and migration**, select the affected computer and open **View resource admission**. Refresh the snapshot to compare available starts, pressure samples and rejection counts. If the sample is stale, check Gateway sampling and database connectivity. For `RESOURCE_DATABASE_BUSY`, check the connection pool in performance diagnostics. Zero starts can also mean the current sample’s credits have been spent.

For `RESOURCE_PREVIOUS_UNCERTAIN`, open the affected Runtime generation. Check the Session, operation ID and elapsed time. Match the ID against `model-resource-timing`, `model-resource-cleanup` and `model-resource-finish-timing` where available. The read-only `GET /admin/api/performance/resources` endpoint requires administrator access to the selected computer. Its pages distinguish queued, active and unconfirmed work.

Copy the page report to share counts and timing without account names, computer names, Session IDs, operation IDs or pagination cursors. Copy one operation ID separately to correlate a call.

An unconfirmed call still occupies capacity. The warning uses `HGW_RUNTIME_CLEANUP_TIMEOUT_MS` and never deletes work. Wait for the original call to close. If cleanup remains unconfirmed, check other work and notify affected users before returning to the Runtime list to confirm a restart. Restart interrupts work in the whole Runtime. If the generation changes or the reply is lost, refresh and check the result before acting again.

### Peer backup

In a multi-computer deployment you can configure encrypted backup between two managed computers: the source exports, encrypts, and commits in the background; the receiving repository holds recovery points; personal and project Runtimes keep running. The page shows whether recovery points are within their target window and how repository capacity is used, and supports rotating repositories, verifying recovery, reviewing repository retirement, and disaster takeover. This is a complete disaster-recovery system with considerable operational detail — read [Encrypted peer backup](../peer-backup/README.md) before operating it.

### Project content migration

In multi-computer mode a project can be migrated from one computer to another. The flow is preflight (listing blockers such as unavailable target storage, a Runtime not yet stopped, or content changed) → prepare and verify a copy → publish the switch. If the source content changed after preparation, a fresh copy is required, so the switch never loses data.

### Runtime quotas

Organization-level Runtime quotas come in two levels — total and per-computer — controlling how many Runtimes the whole organization can allocate. User-level independent quotas are set on user detail pages and cannot exceed the organization's ceiling.

### Typical scenarios

A weekend upgrade: notify users in advance → enter the maintenance window on Friday night (stating the reason) → drain each node → confirm writers have quiesced → run the independent applier for the migration → verify and exit maintenance. Always back up and verify before upgrading.

Retiring a computer: drain it → move its projects away with content migration → stop and retire its Runtimes → detach it → remove it.

<a id="audit"></a>

## Audit

The audit page searches five families of events: administrative operations (every change to users, projects, models, and permissions), authentication (sign-ins, sign-outs, password changes, failures, and lockouts), model denials (who was denied which model and when), the maintenance channel (operations inside the maintenance space), and failed gateway requests.

### Filtering and reading

Filters combine user (username or display name), action name, outcome (success or failure), and time range. Each record shows the time, the user, the action, the request, the result, subject and execution information (subject ID, project ID, configuration revision, instance generation, and more), and the source IP. Actions by the system itself show as "system", and deleted users show as "removed user" — deleting an account never erases its historical traces.

![The audit log: combined filters and event reading](https://jsjm1986.github.io/CoHarness/assets/admin-audit.gif)

### Typical scenarios

Security review: filter failed authentication events for persistent abnormal sign-in attempts and their source IPs; review maintenance-channel events to confirm every high-privilege operation is known.

Incident accountability: locate a configuration change — filter by time and action name to find the actor, the exact change, and the configuration revision at the time.

<a id="governance-recovery"></a>

## Disaster recovery review

Disaster recovery is not part of day-to-day administration; it is the step-by-step review that happens after organization data is rebuilt from backup and before the system reopens. It has its own page entrance (`/admin/governance-recovery`), and only the recovery administrator designated for this recovery can enter.

### The design intent

The core principle of recovery is **no trust or permission is restored automatically**: whatever exists in a backup does not imply it should be restored. A former administrator comes back as an ordinary member and needs fresh grants; computers must re-enroll; old keys, connection credentials, and plugin enablement are never restored automatically; old conversations are read-only, and old tasks and schedules stay suspended. Every step is confirmed explicitly after human review.

### The review flow

The flow proceeds in order. **Account sign-in**: review accounts one by one — restoring one sets a new password (never the old one from the backup), or keep it disabled. **Computer enrollment**: review which computers may re-enroll afterwards; the quarantined former primary cannot return. **Runtimes and old tasks**: first verify data ownership on the owning computer (nonstandard directories require signing in to that computer's own local entry — paths are never uploaded to the primary), then inspect the execution configuration — custom plugins and external connections are reviewed item by item, and new conversations open only after everything passes. Finally, **opening management** requires ticking the acknowledgement: unreviewed accounts stay disabled, computers need fresh credentials, and execution restrictions remain in force.

### Typical scenarios

Rebuilding after a host failure: restore the backup on a new machine → enter the recovery page as the recovery administrator → review accounts, computers, and Runtimes in order → open management → computers re-enroll and users receive their grants item by item.

<a id="scenarios"></a>

## Common administration scenarios

This chapter strings operations scattered across pages into a few complete everyday procedures for quick reference.

**Onboarding a new employee.** Create the account on the users page → grant qualifications such as terminal and plugin management on the detail page → add him to projects with directory permissions → confirm computer access in a multi-computer deployment → tell the user the password must be changed at first sign-in. Models and quotas inherit role defaults and usually need no individual work.

**Offboarding an employee.** Transfer his document ownership on the documents page → delete the account on the users page (sign-in fails immediately, the instance stops, memberships are removed) → audit and usage history remain available. If he was the only user of a computer, consider reclaiming that computer's Runtime quota in a multi-computer deployment.

**Controlling monthly cost.** Read the monthly summary and metering health on the usage page → turn off the regular-user default for expensive models on the models page and open them per person through overrides → confirm every model has a unit price → set independent quotas for heavy users or projects when needed. Remember alerts never block — management works through communication and review.

**Troubleshooting "a user cannot use some feature".** Walk the authorization chain link by link: the user's qualification (user detail page) → the project grant (project detail page or the resource page) → resource sharing (for example the SSH target is shared) → computer access (multi-computer) → member directory permission. Fill whichever link is missing; never loosen other links as a workaround.

**A weekend upgrade or migration.** Back up and verify → enter the maintenance window → drain each node → confirm writers have quiesced → let the independent applier run the migration → verify and exit maintenance → watch the operation ledger and performance diagnostics.

**A broken computer.** With peer backup in place: verify a recovery point on another computer → perform disaster takeover or the governance recovery review → mark the original computer quarantined. Without backup: assess the local data loss and rebuild organization management through the governance recovery flow.

**Security incident response.** Filter the suspicious window and actions on the audit page → disable the accounts involved or revoke qualifications (effective immediately) → reset passwords and rotate webhook secrets and enrollment codes as needed → review whether everyone on the maintenance-space grant list still needs to be there.

## Dev Note

None.
