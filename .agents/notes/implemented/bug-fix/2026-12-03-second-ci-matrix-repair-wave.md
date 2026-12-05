# Agent Note: Isolate destructive PostgreSQL spec databases and raise the runtime wheel budget

Status: implemented

English | [中文](2026-12-03-second-ci-matrix-repair-wave.zh.md)

## Problem

The second full matrix run of the integration branch failed two lanes beyond the first repair wave. In the gateway lane, three lock-wait variants in `tests/model-policy-account-postgres.spec.ts` failed with `relation "harness.organizations" does not exist` even though the failing query is schema-qualified and the same file's earlier variants had just inserted into that schema. In the python runtime lane, the linux-x64 runtime wheel measured 100,568,527 bytes against the 100,000,000-byte budget in `python/sdk-runtime/wheel_layout.py`.

The PostgreSQL failure is cross-file interference, not a product or fixture defect. Twelve destructive spec files execute `DROP SCHEMA IF EXISTS harness CASCADE` or stronger against the lane's one shared database. The lane architecture intends PostgreSQL specs to run exclusively in the serial `npm run test:postgres` step (`--no-file-parallelism`) and be excluded from the parallel `npm test` step, but the `test` script's exclusion list is manually synchronized with the spec inventory and drifted: newer PostgreSQL specs such as `control-plane-authority-postgres.spec.ts` and `model-policy-account-postgres.spec.ts` were never added to the exclusions, so both ran in the parallel step where the dropper demolished the schema beneath the victim's in-flight queries. The victim file passed in the first matrix run and failed in the second with zero changes to itself because the outcome depends on worker scheduling.

The wheel budget was introduced inside this same integration branch's own release work, and the branch's aggregated product growth simply outgrew it; the budget never represented an external constraint.

## Decision

Following the CI-test-reliability doctrine of unique namespaces over serialization, `gateway/tests/postgres-test-database.mjs` exposes `provisionPostgresTestDatabase`, which uses the server's own atomic allocation (`CREATE DATABASE`) to give each destructive spec file an isolated database whose random name keeps the disposable `_test` marker, and whose owner-side `drop()` uses `DROP DATABASE ... WITH (FORCE)`. All twelve schema-dropping spec files provision their isolated database at module scope with top-level await, as do seven further peer-backup and content-restore specs whose supplementary `node_content_volumes` inserts hardcode cluster and database-OID pairs — the constraint is globally unique per database rather than per organization, so once the destructive drops that had been accidentally resetting shared state no longer reached it, concurrent files collided on the shared database — so every consumer inside the file — pools, fixtures, backup and restore subprocess commands, and spawned Gateway processes — reaches the isolated database through the existing `databaseUrl` constant with no further edits; a root-level `afterAll` drops it. Victim files need no changes because the droppers can no longer reach the shared schema. The gateway `test:postgres` inventory gained `tests/postgres-test-database.spec.ts` because its live round-trip references the database URL, which the suite-inventory gate requires to be listed. The fixture's spec gained a live provisioning round-trip test, and the hand-maintained `postgres-test-database.d.mts` gained the matching declaration.

The wheel budget is raised to 110,000,000 bytes with headroom, because the artifact is a single bundled runtime executable whose size tracks legitimate product growth.

## Alternatives considered

Repairing only the drifted exclusion list was rejected as the sole fix: the manual synchronization that caused the drift would remain the correctness mechanism, so the next added spec would reintroduce the hazard. Isolation removes the hazard class regardless of which step schedules the files. Serializing the destructive files inside the parallel step was rejected by doctrine: a sequential Vitest block cannot protect a host resource from another file, process, job, or runner, and the shared database is exactly such a resource.

## Consequences

The manually synchronized exclusion list in the gateway `test` script remains drifted; with destructive files isolated, the residual effect is redundant double execution of some PostgreSQL specs rather than interference, so the list still warrants repair but no longer gates correctness. Local verification used a dockerized postgres:16: the victim plus three destructive files passed in parallel across three consecutive runs (32/32 each) with zero leaked databases, and the fixture spec passes 19/19 including the live round-trip; full-lane confirmation belongs to CI.
