# Agent Note: Managed destination approval

Status: implemented

English | [中文](2026-12-01-managed-source-admission.zh.md)

## Problem

A managed request can select a route whose stored authentication belongs to an operator. The endpoint that receives that authentication and the package source that supplies executable code both require an operator-owned decision.

## Decision

Model discovery binds saved credentials and headers to the saved protocol and endpoint prefix. Personal and project Gateway Runtimes keep deployment Web keys at their configured endpoints. Settings overrides use local credentials and the same public-address pinning as anonymous Web fetch, with domain resolution delegated only to an approved project proxy.

Inspection and installation check a package spec and the registry URLs supplied to pnpm. The Gateway delivers source rules in the private launch credential. A deployment can approve its company mirror without trusting a registry supplied by a member.

## Alternatives considered

Checking only the named route or package form leaves the dispatch target independently editable. Resolving a Web hostname for inspection and then letting the HTTP client resolve it again does not bind the validated address to the connection.

## Consequences

Operator-configured private Web endpoints and configured registries remain usable. An administrator must approve a changed managed destination before deployment credentials or package operations can reach it. [Gateway configuration](../../../../gateway/README.md#plugin-management) owns the source rules.
