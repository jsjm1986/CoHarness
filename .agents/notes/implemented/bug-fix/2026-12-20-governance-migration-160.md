# Agent Note: Preserve both PostgreSQL histories at migration 160

Status: implemented

English | [中文](2026-12-20-governance-migration-160.zh.md)

## Problem

Resource admission and dedicated verification machines each shipped to isolated test databases as migration 160. Replaying a migration could erase evidence or disturb grants. A version number alone also cannot identify the inventory of an encrypted recovery package.

## Decision

Keep resource admission at 160 and distribute the unchanged verification SQL at 161. Both histories require [explicit maintenance](../../../../gateway/deploy/postgres/README.md). Check the complete prefix, pinned SQL names and digests, source inventory, column types, enabled trigger definitions, routine bodies and settings, index keys and predicates, and writer convergence under lock. Move the verification ledger row with its original timestamp only for the recognized preview. Apply the missing SQL in the same transaction. Match each recovery inventory to the original digest before validating rows.

A verifier starts disabled until an administrator enables it. The explicit conversion locks the verification table and checks that the flag still has the original non-null Boolean type and constant false default. A drifted default could otherwise grant access at registration. New registrations also write false explicitly.

## Alternatives considered

Automatic repair during startup would let an ordinary restart change a shared database while other writers still use the old inventory. Editing applied SQL or accepting arbitrary aliases would hide drift.

## Consequences

The candidate and its fallback must both understand 161. Earlier packages need an independent backup of their own generation. In-place upgrades preserve grants. Recovery into an empty installation continues to exclude machine authorizations and transient evidence.

## Verification

Exercise both histories, prior push migrations, aborted transactions, writer isolation, drift rejection and repeated application on PostgreSQL. Reconstruct sealed exports from 159, both 160 histories and 161 into empty targets.
