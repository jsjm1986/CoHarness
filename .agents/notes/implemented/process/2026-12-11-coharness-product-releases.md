# Agent Note: CoHarness product releases

Status: implemented

English | [中文](2026-12-11-coharness-product-releases.zh.md)

## Problem

CoHarness product deployments share the same workspace package versions across many builds. A release directory can identify a local composition of build output, so its name alone cannot establish the source commit, the shipped bytes, or the ability to roll back.

## Decision

The [deployment runbook](../../../../gateway/deploy/README.md#coharness-product-releases) owns the release procedure. A CoHarness product tag binds an independently numbered version to an exact commit. The release workflow stages the same platform archives it attaches to a draft and records their hashes. The node installs from a verified archive and retains the boot directory's build metadata and installation receipt.

A Gateway records its boot identity in the deployment operation ledger alongside its heartbeat. The transaction associates the observation with that heartbeat. The Admin deployment page retains the last observation after a newer legacy heartbeat or node outage. Fallback evidence identifies the candidate and fallback archives and the tested fallback payload.

The complete CoHarness client build embeds the product version. Packaging checks the client build record against the tagged version and commit to keep the settings label aligned with the shipped Gateway.

The archive writer preserves Unicode filenames from the checkout on all release runners.

The [production build](../../../../scripts/build-production.ts) records the platform Runtime fingerprint after the compiler and migration checks. A clean checkout has no fingerprint until that step. The build then verifies the complete manifest and reads the fingerprint back. Verification alone never writes a replacement, so a missing record or changed dependency stops packaging.

The [migration verifier](../../../../gateway/src/release-migrations.ts) owns the reviewed SQL histories. An index can omit an untracked migration that contributed to a directory digest. An archive reader must reject collisions before collecting entries by name and compare the actual bytes with the same histories. Each platform can emit different binaries while carrying identical migrations.

The host binds approval and completed installation to separate records outside the release. Separate host accounts stage dependencies and register the verified installation so package hooks cannot grant launch permission. A missing receipt leaves the directory ineligible. A standby can be installed first without granting it permission to initiate a cutover. Activation checks its specific rehearsal and maintenance epoch. Recovery rechecks the same pair before changing the selected executable. The managed Gateway requires an exact ledger on every startup attempt.

## Alternatives considered

**A migrations-backed release status table.** It adds a version dependency to the governance database and to rollback compatibility for a read-mostly deployment observation. The operation ledger already retains finalized deployment evidence in the organization.

**Inferring a version from the active symlink.** The pointer can advance before the new process starts and report a version that has yet to handle a request.

## Consequences

Release archives and installation records identify their target platform. Distinct process boots retain separate ledger entries. The release observations use the existing database schema, which preserves compatibility with legacy writers during the first cutover.
