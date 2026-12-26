# CoHarness Desktop Shell

English | [中文](README.zh.md)

A thin Electron client for self-hosted CoHarness gateways. The shell loads the
hosted web UI at the top level, so server-side deployments update the product
without a client release — the same model as `apps/android-shell`.

## Multi-server model

On first launch the shell asks for a server address, normalizes it and probes `/.well-known/coharness`. Each attempt has eight seconds to receive the headers and read the complete identity. If the first attempt times out, the launcher shows a network warning and leaves the server list unchanged.

If verification fails, including on gateways that predate the identity endpoint, choose **Add anyway** to confirm the address. The launcher probes once more. If that attempt also fails, it uses the host as the label for the new entry. Window and navigation guards apply regardless of the probe outcome.

You can edit the address while a request is pending. Any edit clears the warning and cancels the confirmation choice, even if you type the original address again. When the request finishes, choose **Add** to check the current address. If the previous request saved a server, it appears in the list without opening a window or clearing your edit.

Each server lives in its own `persist:` partition keyed by origin hash, so cookies and storage never cross deployments. Several servers and multiple windows per server can stay open in one process. Window titles carry the instance name (`[instance] document`) so parallel organizations stay distinguishable.

Same-origin `window.open` becomes a shell window in the same partition (the
multi-runtime flow depends on it); every cross-origin navigation leaves the
shell and opens in the system browser. Downloads use one platform save dialog. Clicking a completion notification reveals the final file, including any name or directory chosen in that dialog. The preload bridge forwards
input events only — no filesystem or shell capability is ever exposed to the
connected server, so a malicious or compromised deployment cannot exceed what
a browser tab could do.

## Development

This package is deliberately **outside the pnpm workspace** (`!apps/desktop-shell`
in `pnpm-workspace.yaml`): it shares no code with the monorepo, and absorbing
the electron/electron-builder closure — install scripts, release-age review,
its pinned transitive toolchain — into the workspace lockfile would tax every
install. Use plain npm here. One sharp edge: the root package.json `workspaces` globs cover `apps/*`, so running npm *inside* the directory makes npm walk up and adopt the monorepo as its project root. Always invoke npm with `--prefix apps/desktop-shell` from the repository root instead.

```sh
npm ci --prefix apps/desktop-shell
npm run typecheck --prefix apps/desktop-shell
npm test --prefix apps/desktop-shell
npm run dev --prefix apps/desktop-shell
npm run dist:mac --prefix apps/desktop-shell
```

Typecheck compiles the shell and checks its test suite separately through `tsconfig.tests.json` without emitting test files. The release workflow runs both checks before the shell tests.

For end-to-end verification against a real gateway, start the shell with
`npm run dev --prefix apps/desktop-shell`, enter the gateway URL (for example a local `pnpm --dir gateway dev`
instance or a production deployment), and sign in. A development escape hatch
`DSH_DESKTOP_SHELL_ALLOW_UNPROBED=1` skips the identity probe for gateways that
predate the well-known endpoint — never ship that in a packaged build.

## Releasing

Tag master with an annotated tag `desktop-v<version>` matching `version` in
`package.json`; `.github/workflows/desktop-shell-release.yml` verifies the tag,
runs the shell tests, builds macOS (arm64 + x64 zip), Windows (x64 + ARM64
NSIS), and Linux (x64 + ARM64 AppImage) on native runners, and attaches the
artifacts to a draft release with sha256 verification.

Signing is opportunistic: when the `DESKTOP_CSC_LINK` /
`DESKTOP_CSC_KEY_PASSWORD` (plus Apple API key secrets for notarization) are
configured, electron-builder signs automatically; without them artifacts are
unsigned and the release notes carry the Gatekeeper/SmartScreen bypass
instructions.

## Icons

From the repository root, run `npm run icons --prefix apps/desktop-shell` to render `shell/firefly.svg` into `build/icon.png` and `build/icon.ico`. On macOS, `iconutil` also generates `build/icon.icns`. When the artwork changes, regenerate all three files on macOS and commit them with the SVG.
