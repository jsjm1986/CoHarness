# Agent Note: Vendor evidence requires installed library imports

Status: implemented

English | [中文](2026-12-02-vendor-packed-install-evidence.zh.md)

## Problem

The vendor release workflow records evidence for each archive. A library-only family can produce that evidence even if no archive is opened when the verifier treats the absence of an executable as success.

## Decision

The pack verifier reads the name and version from each vendor tarball and compares the complete set with the release family's publishable manifests. It installs those tarballs together into a temporary consumer with lifecycle scripts disabled, checks for duplicate vendor packages in the installed dependency tree, and uses plain Node to import each package by its published name. Node must resolve each package entry inside its installed `lib` directory. The vendor workflow records the command that verified the archive directory.

## Alternatives considered

**Inspect archive members alone.** A file listing cannot establish that Node resolves the published entry or that evaluating the entry finds its dependencies.

**Import from the checkout.** Workspace links can supply an entry or dependency missing from the tarballs, so a successful import would not establish that the candidate installs.

## Consequences

A missing, duplicate, or incompatible archive stops evidence collection. Each installed vendor dependency must come from its candidate archive, and each archive must contain its built entry before installation. The temporary consumer can still fetch external dependencies during installation. [The npm release sequences](2026-08-10-npm-release-sequences.md) define the family and publication order.
