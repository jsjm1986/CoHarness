---
name: cordis-plugin-development
description: Use when designing, reviewing, adding, enabling, disabling, installing, configuring, or debugging a plugin, bundle, feature, page, panel, tool, or MCP connection in the current Harness profile, including a shipped plugin that is disabled by default, and for any visual object, decoration, or widget request that names no other destination, which means an installed UI plugin rendered in the Harness Web UI.
---

# Persistent Harness plugins

Author bundles in the workspace. For implementation, call `plugin_manager` with `action: install_bundle` and the absolute package directory as `target`. This updates every session in the current profile and persists across restarts. For agent presets, load `editing-cordis-compositions`.

Do not write the profile's `package.json` or `cordis.patch.yml`, create packages under `$DSH_HOME`, or run pnpm in the profile directory: `install_bundle` performs those steps, and each hand-made write outside the workspace needs its own approval. Every `plugin_manager` action, including `list_plugins` and `list_bundles`, also needs approval without Full access, so call it only when its result decides the next step.

## Design or review

Read relevant references below, check the plugin or proposal against current APIs, and report choices or findings. Only write files, install bundles, or change profile state when the user requests implementation.

## Enable a shipped plugin

Find the `disabled` row id and reason in the shipped patch (`packages/bundle/*/cordis.patch.yml` in source). In a workspace bundle, override it with `disabled: false` and add required Host rows from `apps/cli/config/examples/<feature>/cordis.yml` for opt-in features. Omit dependencies on packages supplied by the dsh installation. Run `install_bundle`.

## Deliver a working plugin first

1. Identify the result and destination. Visual requests without a destination require a plugin in the current Harness Web UI. Standalone images and HTML files are insufficient. Choose reasonable details and install a small version before refinement.
2. Discover only needed APIs using `cordis_inspect` with `{}` for the directory, then `{ query: { platform, provider, method, input } }` for one method. For UI, check Client `Slots.listSubTree`, registration options and props. Beyond static decoration (tool policy, agent context, session state, Chat rows), read `references/practices.md` before choosing an extension point. For UI actions also read `references/user-actions.md`. Start writing once you know the slot and registration API.
3. Read and copy the matching template files into one workspace directory, or author the package, patch, and required Host/Client files there. Before installing, complete the display checklist in `references/host-plugin.md`: meaningful localized titles/descriptions, an original or licensed icon, and exported resources with distribution checks where applicable. This applies to Host-only and configuration-only bundles too; adapt template text and artwork to the request. Check JavaScript syntax and the manifest, then install. Use the installed plugin as the first preview; do not create preview HTML, mock shells, design variants, screenshot scripts, or rasterizer tooling first.
4. Determine live status from the install result's `application` and `warnings`. Logs, process lists and boot payloads cannot confirm it. Verify new rows via approval-free `cordis_inspect`. Avoid `list_plugins` here. After `application: applied`, exercise the capability or inspect live Client registration. Check metadata and icons per `references/host-plugin.md`. Use the connected page when available. Follow `references/verification.md` for page/panel checks or absent browser control and `references/user-actions.md` for actions. Restore any user state changed during testing. Report verification limits. Installation and registration alone cannot verify appearance.
5. Fix observed defects in the same plugin. Once it works, report location, verification and reasons for any display-resource exception. Never silently accept default artwork. Skip speculative variants, optional extras and mock previews. Close any task list.

## Knowledge sources, in order

1. Use `cordis_inspect` for Service methods (`Service`), Event modes (`Event`), available Tools (`Tool`), live Client Slots and theme tokens (`Slots`, `Theme`).
2. Filter `Config.listConfigs` by package `name`, then query the mounted `entry` id for its Config JSON Schema and `packageDir`. Read `<packageDir>/README.md`. Bundled packages resolve from the installation, profile bundles from the profile. Never infer paths from `$DSH_PROFILE_DIR`.
3. For remaining questions, read `lib/index.js` and `lib/types/**/*.d.ts` with JSDoc under `packageDir`. Installed packages omit `src/`. A DSH checkout has `packages/<group>/<name>/src`. Start source diagnosis from a concrete installation or runtime failure.

A profile launch sets `DSH_PROFILE` (name) and `DSH_PROFILE_DIR` (directory) for every shell call. Both are absent without a profile. Only profile-installed bundles appear in its `node_modules`. Use `$DSH_PROFILE` in Bash or `$env:DSH_PROFILE` in Windows preset PowerShell. With `dsh` on PATH, `dsh --profile "$DSH_PROFILE" --dump-config` prints the composition.

## Read next

Use this complete lookup table for the base directory reported by `skill`. Never enumerate the directory. In every deployment, even a source checkout, use file-read to read them, file-write to copy into the workspace, then file-read to verify. Only Host file reads can open skill files in the Desktop `app.asar`. Shell commands (`ls`, `cat`, `cp`, `cmp`), glob and search (native ripgrep), `node` and pnpm fail there. Always copy templates into the workspace before installation or syntax checks.

| Task | File |
|---|---|
| Bundle manifest, locale resources, icons, installation, Host exports and Config | `references/host-plugin.md` |
| Web UI: Client manifest, module loader, slot registration | `references/ui-plugin.md` |
| Connecting an MCP server through a configuration-only bundle | `references/mcp-bundle.md` |
| Page/panel design checks and verification without browser control | `references/verification.md` |
| UI plugin template, including display resources | `templates/decoration/package.json`, `templates/decoration/cordis.patch.yml`, `templates/decoration/index.js`, `templates/decoration/client.js`, `templates/decoration/locale/en.json`, `templates/decoration/icon.svg` |
| MCP bundle template, including display resources | `templates/mcp/package.json`, `templates/mcp/cordis.patch.yml`, `templates/mcp/locale/en.json`, `templates/mcp/icon.svg` |
| Loader patch dialect and the list of installable plugin packages | the `cordis-composition-reference` skill |
| Choosing extension points, contexts, and state mechanisms for upgrade stability and performance | `references/practices.md` |
| Sharing application operations between UI actions and agent tools | `references/user-actions.md` |
