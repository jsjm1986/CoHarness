# Agent Note: Profile changes after a conflict

Status: implemented

English | [中文](2026-12-13-profile-conflict-reload.zh.md)

## Problem

A newer administrator revision can supersede a local edit. Saving that revision alone cannot confirm activation.

## Decision

Keep the profile lock while applying the newer revision and reloading under the existing HMR serializer. Advance the revision after the file write.

## Alternatives considered

Relying on a file watcher cannot give the caller the outcome of this reload.

## Consequences

A failed reload leaves the newer files in place. Clients can distinguish this outcome from an override or a required restart.
