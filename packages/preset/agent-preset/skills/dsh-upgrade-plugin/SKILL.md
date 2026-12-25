---
name: dsh-upgrade-plugin
description: Check installed plugins that stopped loading after an upgrade, identify compatible releases and verify authorized repairs.
---

# Upgrade installed plugins

Start with a report unless the user requested changes. A version exemption and permission to run a package's build scripts each require a separate decision by an authorized administrator.

## Inspect the active profile

Use the `plugin_manager` actions `list_bundles`, `list_plugins` and `list_version_exemptions` when available. Record the package name, resolved version, selected state, activation state and unmet runtime requirements. Check startup diagnostics for the row or bundle that failed. A disabled row can also reflect a saved user preference.

## Select a compatible version

Check the installed package's declared runtime range and the upgrade guide for the API it uses. For a linked checkout, update its consumers and rebuild before widening the declaration. For a registry or private Git source, choose an approved release or revision that satisfies the running version. Leave copies supplied by the application and generated files under `node_modules` alone.

Before replacing an installed version, record its source, version and enabled state, confirm a rollback source is available and preserve existing configuration. Use the deployment's plugin manager and its source policy. Keep credentials out of URLs and reports. If a build is blocked, show the exact pending packages to the administrator. Re-read the list after an approval conflict.

## Verify the result

Check `application` and `nextStep`. For a required restart, verify with a fresh inventory after restart. Compare the selected and loaded versions, confirm the saved configuration and exercise a representative operation. Report any remaining activation failure or exemption.
