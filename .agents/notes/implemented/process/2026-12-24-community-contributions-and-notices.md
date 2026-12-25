# Agent Note: Community contributions and license notices

Status: implemented

English | [中文](2026-12-24-community-contributions-and-notices.zh.md)

## Problem

The repository license is Apache-2.0, but the surrounding documents still described upstream DeepSeek Harness. `CONTRIBUTING.md` said that external pull requests are not accepted, the documentation site linked readers and edits to the upstream repository, and the generated notices named the wrong project. Python wheels and the SSH helper archive omitted `NOTICE`, which holds the MIT notice that upstream requires with every copy.

## Decision

- CoHarness accepts pull requests from anyone. Contributions use Apache-2.0 under section 5 of the license, without a contributor agreement.
- CoHarness code and its modifications are Apache-2.0. `NOTICE` holds the notices of included software. Python wheels and the SSH helper archive include `LICENSE` and `NOTICE`, and wheel verification rejects a wheel without them.
- Reader-facing links, the documentation site identity, and Python project metadata name CoHarness. The README and contribution guide present CoHarness as an independent project without describing its origin; `NOTICE` alone carries the required attribution.
- `SECURITY.md` directs vulnerability reports to a private channel.

## Alternatives considered

**Keep the upstream contribution text as a quoted section.** Rejected: readers take the refusal of pull requests as the policy of this repository.

**Relabel upstream code as Apache-2.0 only.** Rejected: the MIT License requires its notice to stay with copies and substantial portions.

**Change `repository.url` in every package manifest.** Deferred: the constraint gate requires the upstream address, about 400 manifests would conflict with each upstream sync, and this repository does not publish those npm names.

## Consequences

A contributor can work from the documents without knowing the upstream policy. An upstream sync that touches these documents must keep the CoHarness text. The npm packages declare Apache-2.0 without carrying license files, so publishing them from this repository first requires adding `LICENSE` and `NOTICE` to each tarball.
