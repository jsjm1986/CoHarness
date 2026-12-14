# Agent Note: Resume an interrupted document directory registration

Status: implemented

English | [中文](2026-12-12-document-storage-registration.zh.md)

## Problem

The first private document binding can outlive a process that recorded only its public or public and metadata directories.

## Decision

Under the existing scope lock, a preparing binding may finish registering the exact initial entries after checking for absent metadata and object storage. The inventory writer deduplicates matching entries.

## Alternatives considered

Repairing partial records on a ready binding could attach unrelated data to an active scope. Requiring a completed inventory before first creation prevents a clean retry.

## Consequences

Existing objects and conflicting locations still require explicit recovery. A repeated open of the completed binding leaves the directory inventory unchanged.
