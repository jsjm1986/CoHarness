# Agent Note: Gateway owns Systemd VNC state

Status: implemented

English | [中文](2026-12-02-systemd-vnc-state-ownership.zh.md)

## Problem

Systemd runs VNC providers under separate user IDs. The node's Gateway user owns the endpoints, grants, and audit files. A change in the administrator panel replaces the configuration with an owner-only file. Sharing those files directly makes the provider depend on cross-user access for startup, audit appends, and configuration refresh.

## Decision

The VNC provider on Systemd uses the authenticated node Gateway for configuration, grant updates, and audit. Administrator operations retain current administrator eligibility while updating the shared state. The Gateway binds the directory to its configured organization during startup. New events record the PostgreSQL organization and account IDs. The Gateway appends consent and attachment events in order and accepts detach only for an attachment owned by the authenticated Runtime generation.

## Alternatives considered

An OS group could make the files available to each service account. That would share the entire audit history with each admitted account and make directory isolation depend on service-account configuration.

## Consequences

The Gateway keeps the existing audit file and makes it owner-only before serving managed desktop state. Members see their own account's events even if a display name changes. Legacy rows carry a mutable username alone, so the bound organization's administrators retain access to those rows. The Admin list validates the common event fields and preserves event-specific historical fields. Each Systemd Runtime writes required new recordings to its private home with owner-only file permissions. Other launchers keep their existing file configuration.

## Verification

The Gateway tests verify historical audit retention, actor and administrator reads, administrator role withdrawal, reassigned usernames, restart and cross-organization directory reuse, ordered writes, and generation-owned detach during stop. The VNC provider test verifies configuration refresh, the authenticated audit queue, and private recording through the mounted service.
