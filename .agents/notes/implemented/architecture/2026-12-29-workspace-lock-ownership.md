# Agent Note: Local dependencies across independent locks

Status: implemented

English | [中文](2026-12-29-workspace-lock-ownership.zh.md)

## Problem

The root install sees only the pnpm workspace. Gateway, Admin and the deployment plugins use separate manifests. A frozen root install can succeed while a second lock omits a viewer or selects an older registry version of a Host service.

## Decision

[Workspace constraints](../../../../scripts/check-workspace-constraints.ts) check the member set and the destination of local links. A direct runtime dependency takes precedence over a development declaration. A local override on a peer also gives that peer a runtime link. Gateway and Admin must declare the same direct dependencies in their npm and pnpm locks.

The directory guard and Steward tools declare required Host peers as local development dependencies. The directory pickers remain direct dependencies of the guard. The guard can run without the optional Gateway runtime. The [Gateway](../../../../gateway/README.md) mounts these plugins in a Host that provides the services.

## Alternatives considered

**Copy one lock.** Independent changes to the browser and collaboration packages add different workspace links. Choosing either complete file loses the other additions.

**Resolve private peers from the registry.** An older published package can satisfy a wildcard even though its API differs from this checkout.

## Consequences

Changing the location of a local package can require updates in several locks. The check rejects missing direct links before packaging. Transitive resolution, installation scripts and generated remote clients still require separate acceptance in a build environment.
