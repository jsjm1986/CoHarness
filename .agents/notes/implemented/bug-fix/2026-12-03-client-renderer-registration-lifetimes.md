# Agent Note: Scope browser registration bindings to the installed renderer

Status: implemented

English | [中文](2026-12-03-client-renderer-registration-lifetimes.zh.md)

## Problem

A Slot entry may outlive the renderer that displays it. Its child renderer closes over a particular Host, and its injected actions come from that Host’s store. An entry identity alone cannot identify either value. A memoized caller can also retain an already mounted [Factory occurrence](../architecture/2026-09-10-component-factories-and-local-slots.md) across root contribution changes.

## Decision

Each renderer owns a separate set of bindings for each Host it serves. Registrations, Session bundles and sources retain stable bindings within that set. A single root contribution subscription publishes the revision through React context to ordinary outlets and Factory occurrences. An unchanged slot name retains its external subscription through parent updates.

A caller yielding a [declaration injection](../architecture/2026-08-05-slot-declaration-injection.md) owns the lifetimes of later declarations of that slot, including their teardown. A declaration that is already collapsing tears down immediately. During caller unload, the active declaration waits for the controller’s turn in the caller’s disposal sequence. The controller and declaration opt into a final owner cleanup so a failed ordinary disposer can retain its dependencies while the Fiber still retires those registrations after the ordinary phase. See the [Cordis primer](../../../../docs/cordis-primer.md).

## Alternatives considered

Adding the Host to a module-level cache key would continue to reuse injected actions when a new renderer attaches to the same registry. Subscribing every mounted Factory to the root roster would allocate a listener per occurrence.

## Consequences

Replacing a renderer reconstructs its injected props and authorized child renderers. Installing or withdrawing a root contribution updates existing occurrences while preserving their component and store identity. Registrations returned to Cordis generators preserve their original effect handle.

## Verification

The [renderer tests](../../../../packages/client/ui-renderer/tests/scoped-slots.client.spec.tsx) reuse an entry across renderer and Host changes and count subscriptions through repeated owner updates. The [Factory tests](../../../../packages/client/ui-renderer/tests/factory-slots.client.spec.tsx) install and remove a contribution beneath a memoized parent. The [registry tests](../../../../packages/client/runtime/tests/slots-service.client.spec.ts) hold a consumer open during disposal and check ownership of early and late declarations.
