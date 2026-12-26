# Agent Note: Server-selectable desktop and Android shells

Status: implemented

English | [中文](2026-12-22-server-selectable-desktop-and-android-shells.zh.md)

## Problem

CoHarness is open source and every organization deploys its own gateway origin, but the Android shell baked one deployment's URL in at build time and no desktop client existed at all. A shell that hardcodes `harness.example.com` forces every other deployer to rebuild the client, and a user belonging to two organizations could not use both from one installation.

## Decision

The Gateway serves an unauthenticated identity document at `/.well-known/coharness` with the product name, version, and instance name. Both shells normalize user input to a bare origin and probe that document. Gateways that predate the endpoint cannot pass the probe, so the desktop launcher allows users to confirm an unverified address. Window and navigation guards apply to every server.

A gateway can send HTTP 200 and stall before it finishes the identity document. The desktop probe therefore uses one deadline for the request and the body. On expiry it reports a network failure and asks the transport to abort. The launcher can then offer confirmation even if the transport takes longer to stop. A late identity cannot verify the address or supply its label.

The desktop launcher permits one add request at a time and associates its result with the input revision at submission. Comparing addresses alone would let an old warning reappear after a user edits the address and restores it. Each edit invalidates the confirmation. The main process saves successful additions before replying, so the launcher still refreshes the list after an edit and leaves the new input and window selection alone.

The desktop shell at `apps/desktop-shell` is a thin Electron application that loads the gateway URL at the top level, so server deployments update the product without a client release. It keeps one process with a two-dimensional window matrix: several servers stay open in parallel, each in its own `persist:` partition keyed by origin hash, and each server keeps as many windows as its `window.open` flow creates. Window titles carry the instance name. Same-origin `_blank` targets become shell windows in the same partition because the multi-runtime flow depends on them; cross-origin navigations leave the shell for the system browser; downloads route through the platform save dialog. The preload bridge forwards input events only, so a malicious or compromised server can never exceed what a browser tab could do. The package stays outside the pnpm workspace with its own npm lockfile because it shares no code with the monorepo and the electron-builder closure would tax every install. The `desktop-shell-release` workflow builds macOS, Windows, and Linux artifacts per CPU architecture on native runners and attaches them to a draft release with sha256 verification, and the web settings page links that release page so end users can discover the download.

The Android shell chooses its server at runtime instead of build time. `ServerConfigActivity` is the launcher entry: it manages the server list, probes candidates, and forwards straight into the shell once an active server exists, with an app-icon shortcut as the way back in. `MainActivity` constructs its `CapConfig` through the Builder before the bridge initializes. The Builder inherits nothing from `capacitor.config.json`, so every declared value is copied explicitly — including the plugins object that carries the push presentation options and the logging and initial-focus flags whose Builder defaults invert the parsed ones. Mobile keeps one active server at a time; crossing origins replaces the WebView storage wholesale. Push registration stays web-layer driven and follows whatever server is configured, and self-hosted deployments without vendor push credentials use UnifiedPush.

The desktop icon renderer reads `apps/desktop-shell/shell/firefly.svg` so contributors can regenerate the desktop assets without an Android checkout. The Android launcher keeps its own artwork with room for its adaptive icon mask.

## Alternatives considered

**Build-time branding per deployment.** Rebuilding the shell for every organization reintroduces the distribution problem for every deployer and cannot serve users who belong to two organizations at once.

**In-shell tabs instead of parallel windows (desktop).** A tab strip expresses one dimension of what is inherently a two-dimensional matrix — several servers times several windows per server — while duplicating window management the operating system already provides.

**Skipping the identity probe.** Accepting any typed URL turns typos and foreign addresses into unexplained broken sessions, and removes the version compatibility fuse the shells need as their bridge protocol evolves.

## Consequences

The Gateway gains one unauthenticated endpoint that reveals only the product, version, and instance name. The probe-degradation flow keeps the desktop shell usable against pre-endpoint gateways from its first release, while upgraded gateways still benefit from verification: the instance name labels windows and a clean probe skips the confirmation step. The desktop shell additionally retains a development-only escape hatch for pre-endpoint staging servers. Unsigned desktop artifacts require the documented Gatekeeper and SmartScreen bypasses until signing secrets are configured. Android users switching servers lose the previous server's local session state with the storage wipe, which matches the mobile one-server-at-a-time model.
