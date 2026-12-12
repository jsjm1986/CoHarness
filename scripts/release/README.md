# Release evidence

English | [中文](README.zh.md)

## Summary

Publication requires accepted upstream decisions and CI evidence for the exact candidate and tested artifacts. The family workflows own packaging and registry writes. This reference defines readiness inputs; it does not certify a release or supply missing environment proof.

## Contents

- [Candidate and evidence](#candidate-identity)
- [Failures and recovery](#release-failures)
- [Verification ownership](#verification-owner)

<a id="candidate-identity"></a>

## Candidate and evidence

The npm packer stops before creating the output directory if no publishable members remain after filtering private packages. Before a registry call, the npm publisher matches `publish-order.txt` to the complete ordered family at the verified tag. It verifies the listed tarball paths and bytes against the publication evidence. An empty or incomplete list fails before upload.

The publishing workflow's `evidence_runs` input names comma-separated CI run IDs for its exact commit. The authenticated preparation step downloads `gate-evidence-*` artifacts and writes `.artifacts/release-evidence/readiness.json`. The publish job reuses the current run’s completed pack or wheel-validation job. For `npm-pack`, preparation and publication require the selected family’s workflow. The Vendor packer checks declared entry points, source trees and file patterns against tar members.

[Requirements](requirements.ts) derive mandatory proof from the candidate diff. The report cannot subtract checks. [The guard](readiness.ts) checks the actual job and run, downloaded report bytes, environment and SHA-256 artifact inventory before registry writes. Stable report fields retain outcomes and identities; wall clocks, timestamps and runner instances remain observations.

Python releases and changes affecting Python in any release family require an SDK check and one native runtime report for every [wheel platform](../../python/sdk-runtime/platforms.json). Preparation and verification match the target job, runner OS, process platform and architecture. Python preflight can use the current run’s completed wheel jobs alongside the supplied runs.

An alignment release matches exactly one manifest: `targetVersion` owns dsh; `releaseVersions` names other families. An ordinary product release needs one previously accepted record with `accepted.upstreamCommit` and an ancestor `accepted.localCommit`. The current upstream target must remain that accepted target. Changed paths, including both rename sides and vendor inputs, need recorded ownership. These fields record reviewed facts; copying them from an unrelated run cannot satisfy the guard.

<a id="release-failures"></a>

## Failures and recovery

Missing or ambiguous records, pending decisions, empty verification, unclaimed inputs, mismatched commits, changed artifacts, failed checks and invalid environments stop publication. Correct the underlying record or verification and produce new evidence. Existing failures and missing environments are not waivers. Do not relabel a changed upstream target as an ordinary product release.

`pnpm run publish:npm-baseline pack` builds a timestamp-versioned local bundle from a stable source commit. `pnpm run publish:npm-baseline verify --manifest <path>` checks an existing publication. The legacy `release` and `publish` subcommands exit before building or contacting a registry. Publish committed family versions through the protected Release (dsh) or Release (vendor) workflow with the candidate evidence above. Native releases use the version and tag rule in their [existing verifier](../../native/system/scripts/verify-release.mjs).

<a id="verification-owner"></a>

## Verification ownership

Linux source audits, both SDKs, Gateway and Admin UI supply their own evidence. Android is optional and excluded from default release requirements; its manual checks do not certify real push delivery. Native Windows cannot be replaced by Wine. Kernel confinement and real-provider calls require their owning workflows. Release maintainers own these environment-dependent acceptances and the final protected-environment approval.

The [decision](../../.agents/notes/implemented/process/2026-09-21-candidate-bound-gate-evidence.md) explains the retained upstream executor and shadow selector. The unit and executable rejection cases in [readiness tests](readiness.spec.ts) cover guard behavior without contacting a registry.
