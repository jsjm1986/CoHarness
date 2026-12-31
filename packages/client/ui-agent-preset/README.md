---
description: "Agent-preset surfaces: the default for later sessions, this session's seat, and the composition editor"
kind: "package-reference"
---

# dsh-client-ui-agent-preset

English | [中文](README.zh.md)

The agent-preset surfaces: a General-settings row choosing which [preset](../../preset/agent-preset-registry/README.md) new sessions are composed from, a chip on the new-session screen choosing the next session's, a read-only label in the session header, and a settings section that manages the roster — copy, delete, default, and the way into a preset's own files.

Each retained Workbench Session owns its preset chip and roster reads. Reads resolve the currently mounted namespace in that Session’s Context and recheck its generation before publishing the reply. Selection captures that Session’s browser identity, so focusing another pane cannot redirect a pending choice. The no-session creation flow and settings retain their current-space staged choice. While a new Session is being prepared, its originating Session cannot consume that choice; the destination receives it after selection. It never applies to a different runtime’s blank Session.

## Summary

Use this package to choose the agent preset for a new Web GUI session, see the active preset in the session header, and manage available presets in Settings. The Agent mode picker is shown by default; Settings can hide it without changing running or historical sessions, and while it is hidden new sessions compose from the deployment default with the saved default parked until the picker returns. A preset fixes at session creation, so changing the selection or default affects only later sessions. If the deployment provides no presets, these controls stay hidden and every session uses the host composition.

## Table of Contents

- [Why it is a new-session preference](#why-it-is-a-new-session-preference)
- [The new-session chip](#the-new-session-chip)
- [The session-header label](#the-session-header-label)
- [What it reads and writes](#what-it-reads-and-writes)
- [The management section](#the-management-section)
- [When the surfaces are absent](#when-the-surfaces-are-absent)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="why-it-is-a-new-session-preference"></a>
## Why it is a new-session preference

A staged preset for the next bootstrap conversation is not consumed by a blank conversation on another Runtime. Foreign creation uses that Runtime’s existing defaults. Settings-roster invalidations remain bound to the bootstrap Runtime.

A blank conversation reads presets from its own Runtime. The picker and title share a pending read for that Session. An unbound new conversation uses the entry Runtime.

A session's preset is fixed when the session is created — the host refuses to adopt an existing session under a different one, because that session's history was produced under the first preset's tools. So this row cannot be a live switch, and it says so: changing it applies to sessions started afterwards while running sessions keep the composition they began with.

<a id="the-new-session-chip"></a>
## The new-session chip

*Allow switching Agent modes* works independently of *Show coding view*. The picker reads the roster when its computer connects or reconnects. Reconnecting another computer leaves that read intact. If the first read fails, choose *Retry loading Agent presets*. An empty roster or a disabled *Allow switching Agent modes* policy keeps the picker hidden. A confirmed change in Settings refreshes the picker even if the notification is missed.

The *Allow switching Agent modes* preference controls the new-session picker. While it is off, unnamed sessions use the deployment default, and the settings default selector and Creator entry are disabled; the saved default remains available when the picker is enabled again. Choosing a healthy default while selection is enabled also synchronizes the current blank session. Creator starts a new task using the `cordis` preset; the Plugins page's **Add plugin** menu offers the same entry.

In a conversation’s **…** menu, **Create plugin from chat** opens a separate Creator draft in the same Runtime. Edit the request or send it to start writing. The inserted reference uses the source ID. Sending resolves a bounded, read-only snapshot of saved messages. Long conversations can omit earlier details. The source keeps its draft and running task. A project draft requests private visibility. Files saved in a shared directory still follow its permissions. This action grants no installation or publishing rights.

A second surface, beside the workspace picker on the new-session screen. It sits there rather than in the composer because that is where the choice is still open: a control that spends most of its life disabled belongs on the screen where it still works.

The chip opens on the deployment default and its pick is *staged* — the screen precedes the session it would apply to. The stage reaches a session when one becomes current and is still blank, which covers both the session the workspace connect created and the blank one it reused; riding along on `sessions.create` would miss the second. It is spent on first use, so the next new session opens on the default again, exactly like the workspace picker beside it. Changing *Show coding view* preserves the staged pick.

The chip keeps an unapplied stage while the current session is nonblank; it can apply that choice when a blank session becomes current. The Host independently refuses a switch that fails its blank-session check with `agent-preset-locked`. A refused pick announces itself in a banner naming the preset and cause, including when the picker is hidden; the trigger retains the reason as its title until the next attempt.

Each chip serializes selections. Settings waits for the active selection and rechecks its captured blank session before applying a default. A selection consumes its own stage before sending the request, so its response cannot erase a later choice. An apply request arriving during that selection is coalesced for the same staged choice and session; clearing or replacing the stage, or leaving that session, cancels the queued request.

<a id="the-session-header-label"></a>
## The session-header label

The header reports the active preset as a status. Look under **+N** when space is tight or **…** on phones. The preset stays fixed for this session. It reads the preset from the session's own summary and resolves the display name against the same roster the General row reads. Forwarded `agent-preset/selected` owner events fold committed blank-session switches into that shared summary in every tab; the initiating tab may already have applied the RPC echo, and the merge is idempotent.

<a id="what-it-reads-and-writes"></a>
## What it reads and writes

Options and the current default both come from one `agentPreset.list` call. The roster already reports which id a session with no explicit choice gets, so the row needs no settings-schema introspection; the write targets the `agent-presets` settings namespace's `default` field, which is what the host resolves at creation.

A locally authored preset is exactly as privileged as the plugins it names, so the list marks `user` rows rather than presenting every preset as shipped and vetted.

Preset files publish one unlocalized `name` and `description`, which Web uses for every `user` row and unknown `system` row. For the five shipped ids (`standard`, `ptc`, `minimal`, `cordis`, and `external-plugin`) and the legacy `code` label for PTC, Web resolves both fields from its active locale only when the roster marks the row `system`; an identically named `user` preset keeps its file metadata.

The row re-reads on `settings/document-updated` for its own namespace and on `connection/reset`: the roster is a live directory and the default is a settings field, so an external edit or a reconnect can both move it.

<a id="the-management-section"></a>
## The management section

A fourth surface, its own settings page (`settings.section` id `agent-presets`, ordered after Models — choosing a model is routine, composing an agent is the deployment-shaping act behind it): the roster as cards, a copy dialog as the only way a preset is created, and a read-only viewer over the shipped compositions.

The section leads with the picker preference — a switch writing `modeSelectionEnabled`, the namespace's second field. While it is off, the new-session chip is absent and an unnamed session composes from the deployment default; the saved `default` is parked rather than rewritten, and comes back when the picker is shown again. After either write the host roster supplies the effective default, and when the current new-session surface already holds a blank session the section syncs that exact session through the chip's own select path — started and historical sessions are untouched. A hidden picker disables the default pick and the Creator entry, which would both claim an effect the host refuses to apply, while viewing, copying, location, and deletion stay available; the switch itself is disabled while a write is in flight or the namespace declines this browser's writes (a read-only provider, or a project scope whose manager owns the field). Disabling mode selection leaves Settings open.

The browser edits no composition text. Editing YAML in a web textarea was a weak surface (no completion, no highlighting, no diff), so a new preset is a host-side copy of an existing one — the dialog collects an id (it becomes the directory name, which is why it must be named up front and cannot change later) and an optional display name, and `{ from, id, name? }` is all that crosses the wire. Everything else — description, composition, skills — is edited in the preset's own files, and the page's other job is getting the user TO those files: the copy completes by opening the new directory, and every custom row keeps a location action. Where the host has no desktop opener (`hasDocument: false` on the roster; remote and container deployments), the same actions answer the directory as text on the row instead of offering a button that would spawn into nothing.

A preset publishes its own description, of any length, and the grid sizes every card row alike — so an unbounded description would set the height of the whole roster. Cards clamp it to four lines and offer the rest in a tooltip, attached only while the text is actually cut off. The clamp is CSS, so the whole description stays in the accessibility tree whatever the card shows.

A shipped preset opens in the read-only viewer. It is the known-good composition a copy starts from, so reading it is the point; it offers no location and no delete — its install is overwritten by upgrades and is not the user's to manage. The intro carries the guidance a create button used to imply: duplicate an existing preset and make it yours, or let the agent draft one in Creator mode. A confirmed copy or removal starts a new roster read and invalidates older replies.

A known shipped preset also carries its own help: "Mode details" and "How to use" open a read-only reader with curated explanation and example tasks for `standard`, `ptc`, `minimal`, `cordis`, and `external-plugin`. Help never changes the selection — it exists so a user can choose between shipped modes without starting a session to find out. Custom presets own their capability claims, so the buttons appear only on shipped rows.

Beside copying sits the conversational entry: when the roster carries the self-referential `cordis` preset, a dashed add-card (the Models page's affordance) stages it and starts a new session — the section closes the settings panel through the shell's owner-prop `close` and the new-session chip's own applier composes the blank session the workspace flow produces. The seat keeps a late roster load from regressing the display: staged pick first, then the composition the current session already carries, then the deployment default.

The dialog mirrors the host's own containment rule (`[a-z0-9][a-z0-9-]*`) and refuses a name already in use — a copy never overwrites. Both checks are conveniences: the host re-applies them and its answer is what the dialog reports on failure.

Deleting removes the preset directory. Sessions already composed from it keep running — a composition is mounted once at session creation and nothing re-reads the file.

A roster row carrying `broken` (the host's shape check found the composition missing or unloadable) renders as a marked card: red border, a "Failed to load" badge (what discovery observed, not a claim that the files are damaged — the usual cause is a composition the user just edited or deleted), the reason verbatim, the body disabled — it cannot become the default — and duplication disabled, since a copy of a broken preset is another broken preset. A broken custom row keeps its location and delete actions, because the files are where it gets fixed and deleting is how a ghost directory (composition deleted by hand, directory still blocking the id) is cleared; a broken shipped row withholds the viewer too — there is no readable composition to show. The two pickers (the General row and the new-session chip) drop broken presets entirely: they choose the NEXT session's composition, and offering one that cannot compose would only defer the failure to the session start.

Setting the default writes the `agent-presets` settings namespace, which the host exposes to configuration clients ([`dsh-apiproxy`](../../host/apiproxy/README.md) keeps an explicit allowlist — a namespace outside it makes a picker move and then silently forget).

`agentPreset.read`, `copy`, `openDocument`, and `remove` are loopback-pinned ([`dsh-client-connection`](../connection/README.md)): a composition names the plugins a session runs, so reading one is reconnaissance, and the rest manage the roster and drive the host desktop. `agentPreset.list` is not — it carries ids, trust, display metadata, and the path-free capability and policy flags (`authorable`, `modeSelectionEnabled`), and a LAN client's picker needs it.

<a id="when-the-surfaces-are-absent"></a>
## When the surfaces are absent

A deployment that composes no presets answers with an empty roster, and the row, the chip, the label, and the section all render nothing — every session then shares the host composition, and there is nothing to choose between or manage. A deployment that configures no writable root answers `authorable: false`, and the section stays a read-only browser: the shipped compositions still open in the viewer, but every copy action is disabled with the reason as its tooltip rather than offering a dialog whose create always fails. A roster answering `modeSelectionEnabled: false` hides the chip and the General row — the section keeps managing the roster with its selection affordances disabled, and the header label still reports what each session was created with.

<a id="model-experience"></a>
## Model Experience

Indirectly, through the preset a later session is composed from; the preset it selects owns every model-facing effect.

#### KV Cache effect

No direct invalidation. Changing picker visibility or the default does not alter a running session's composition or prefix, or a historical session's recorded preset; a session created afterwards establishes its own prefix from its own composition.

## Known Limitations and Deferred Work

- **A preset without metadata is listed by id** — display text is optional, and a copy given no name deliberately falls back to its directory name rather than presenting itself identically to its source.
- **A revealed path is display text, not a link** — where the host has no desktop opener the row shows the directory to copy by hand; the browser cannot open a host filesystem location itself.
- **Composition edits are invisible to the page** — the files are edited outside the browser and nothing on the wire announces a file change, so the roster re-reads on its own actions, `settings/document-updated`, and `connection/reset`, not on every disk edit.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
