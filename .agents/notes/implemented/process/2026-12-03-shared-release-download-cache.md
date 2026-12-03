# Agent Note: Verified archives in shared build caches

Status: implemented

English | [中文](2026-12-03-shared-release-download-cache.zh.md)

## Problem

The primary and workspace runtime builders can request the same pinned archive concurrently. Callers need a complete file with the locked digest, including when another build stops partway through a download.

## Decision

A verified cache hit leaves the file untouched. Builders sharing the cache run in one host PID namespace. A miss acquires the [file writer lock](../../../../packages/util/atomic-write/README.md) for that digest and rechecks the cache. The owner hashes downloaded chunks while writing a private partial file, then renames the verified file into place. Every owner of the lock can discard its predecessor's partial file. Different digests can download concurrently.

## Alternatives considered

Publishing before verification exposes incomplete archives to other builders. Independent downloads to private files avoid that exposure but duplicate network traffic, and a checksum failure in one build could discard the archive another build just published.

## Consequences

Local verification consumes a fixed-size read buffer and preserves the identity of valid cached files. A caller with a lower size limit refuses an oversized cached archive and leaves it available to other builders. A builder can wait up to `DSH_RESOURCE_DOWNLOAD_TIMEOUT_MS` to acquire the lock. Its own download has the same timeout.
