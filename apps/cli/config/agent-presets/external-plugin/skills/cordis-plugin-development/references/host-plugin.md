# Bundles and Host plugins

A bundle is a package whose `package.json` declares `dsh.bundle.patch`; the YAML patch inserts plugin entries. Give the package and rows unique names; use the Loader's existing YAML syntax, including `!!js` where expressions are needed. Read an existing patch before editing it: a matching override replaces the complete `config`.

## Manifest

A Host-only bundle needs no dependencies, install scripts, or build tool:

```json
{
  "name": "@local/my-plugin",
  "version": "1.0.0",
  "private": true,
  "type": "module",
  "exports": { ".": "./index.js" },
  "dsh": { "bundle": { "patch": "./cordis.patch.yml" } }
}
```

`cordis.patch.yml`:

```yaml
- insert:
    - id: my-plugin
      name: '@local/my-plugin'
      config: {}
```

## Display metadata and icon

Plugin Manager and Settings read `meta.title` and `meta.description` from exported locale JSON and an icon from exported resources without activating plugins. Complete this checklist before installation:

- Write a recognizable title and a description of the capability in `locale/en.json` under `meta.title` and `meta.description`. Add the same fields for the user's language and other supported locales, such as `locale/zh.json`; do not leave template copy unrelated to the delivered plugin.
- Create an original icon or use artwork whose license permits redistribution, retaining any required attribution.
- Export `./locale/*.json` and `./icon`; retain existing runtime exports. Keep the patch, locales, icon, and every runtime file in `files`, updating it whenever you add modules or assets. For a packed or published bundle, verify the actual packed file list. Local directory installation links the checkout instead, so check the files directly; `files` does not filter a linked directory.
- Check that the icon is a valid image of the declared format and satisfies the path and size limits below. An accepted filename alone does not establish that its bytes render.

For example, the locale file contains:

```json
{ "meta": { "title": "My Decoration", "description": "Draws a badge under the composer." } }
```

```json
{
  "exports": { "./locale/*.json": "./locale/*.json", "./icon": "./icon.svg" },
  "files": ["index.js", "cordis.patch.yml", "locale/*.json", "icon.svg"]
}
```

A package-root plugin may instead declare a top-level `icon` in `package.json`; it takes priority over `./icon` and is a path relative to the manifest directory. A subpath plugin such as `my-plugins/search` is not a package and never reads a `package.json`; it exports `./search/locale/*.json` and `./search/icon` instead. Icons may be SVG, PNG, JPEG, or WebP up to 256 KiB and must stay inside the package; absolute paths, URLs, and symlinks leaving it are rejected. Missing fields of a package-root plugin fall back to `package.json` `name` and `description`, and missing images use the panel's default artwork; malformed metadata produces a diagnostic and keeps the valid text.

After installation, verify the intended title and description in bundle details and plugin rows, plus the rendered icons, in English and the user's locale where supplied. Check for metadata diagnostics and unintended fallbacks, and that each plugin row shows its own exported icon or, when it has none, the generic artwork. Without browser control, inspect the installed resources and report that rendered display remains unverified; do not claim visual success from installation alone.

An existing plugin's metadata may remain unchanged when it still describes the requested result. A disposable test fixture or an explicitly requested metadata-free package may omit resources, but explain each omission in the delivery report. A Host-only or configuration-only bundle still has a visible inventory entry; neither is an exception by itself.

## Host plugin export forms

`index.js` exports one of these forms; do not mix them:

- `export function apply(ctx, config) {}` with optional `export const inject = ['tools']` and `export const Config`.
- A service class as the default export.

Register every resource inside `apply` with `ctx.effect` or `ctx.on` and return its cleanup. A plugin that declares `Config` validates the row's `config` at activation; query `Config.listConfigs` for an installed plugin's schema before writing its `config`, and follow `$defs` references in the returned document.

## Install, enable, and observe

`plugin_manager` `install_bundle` performs package installation and bundle selection; do not reproduce those steps with shell commands. Only pass `approvedBuilds` after the user explicitly approves the reported pending build scripts. Preserve returned failures and pending states; report success only after observing the requested capability.

`list_plugins` and `list_bundles` return exact identifiers for existing installations. `set_plugin` and `set_bundle` toggle them; `remove_bundle` removes a bundle. Inspect saved-state and activation outcomes separately: `failed` requires diagnosis, `overridden` means a higher-priority layer wins, and `restart-required` means the change is not live. Do not infer updated browser code from an unchanged slot id.

## Hot reload (HMR)

Profile composition and linked bundle code reload in-process through HMR; do not restart the Runtime or Host to pick up a normal edit.

- Any `plugin_manager` action (`install_bundle`, `set_plugin`, `set_bundle`) and any edit to the profile's `cordis.patch.yml`, `$DSH_HOME/cordis.patch.yml`, or profile `package.json` runs `reconcileProfile()`: it compares loaded modules against disk, evicts changed modules, and restarts only the affected Loader entries. A recomposition replaces loaded modules whose files under the profile directory or a linked package target changed on disk; edits to a linked workspace bundle therefore take effect without a process restart. Toggle `set_plugin` off→on to reload an edited linked workspace bundle, and verify the new code's behaviour before claiming success.
- The base `hmr` row ships `root: []` (no source watcher), and a bundle's own `cordis.patch.yml` is not watched. Editing those files requires one recomposition trigger; a profile patch may set `root` on the `hmr` row if save-to-reload is desired. If watching a directory outside the profile directory (a workspace bundle), also set `ignored` on that row without `**/.*` — the default pattern matches the `..` path segments of the relative path and the watcher then ignores the whole root.
- A failed reload (`dsh: reload failed: N entries did not activate`) is retried by the next recomposition after the file or dependency is fixed. A replacement that fails to import reports `failed` with its load error, and later recompositions retry it once fixed. In gateway-managed deployments (e.g. CoHarness), `install_bundle` runs pnpm in the profile and may move the gateway-mounted policy packages `@deepseek-ai/dsh-model-governance` and `@deepseek-ai/dsh-directory-guard` into `node_modules/.ignored`; restore them under `node_modules/@deepseek-ai/` and recompose instead of restarting the Runtime. A pnpm store mismatch (`ERR_PNPM_UNEXPECTED_STORE`) is a host pnpm configuration problem to fix first.
- `restart-required` describes what recomposition cannot apply, such as a host/loader module loaded outside the Loader tree or a package moved out of its profile mapping. Restart only when the launch credential/launch stamp changed in a gateway-managed deployment (for example the gateway-only `HGW_PLUGIN_INSTALL_SOURCES` policy), when the loader reports pending host modules it cannot replace, or when module comparison / the ES module cache cannot be inspected.
