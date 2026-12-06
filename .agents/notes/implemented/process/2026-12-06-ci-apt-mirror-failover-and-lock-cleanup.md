# Agent Note: Canonical HTTP Ubuntu APT mirrors with Azure HTTPS failover and orphan lock cleanup

Status: implemented

English | [中文](2026-12-06-ci-apt-mirror-failover-and-lock-cleanup.zh.md)

## Problem

Hosted Ubuntu CI jobs (`ubuntu-24.04` and `ubuntu-latest`) suffered simultaneous provisioning timeouts across `node 24 / benchmarks`, `node 24 / coverage` (CJK font install), `web verification` (`playwright install --with-deps`), and `sandbox-proof / landlock` (`musl-tools`) with repeated `Ign: https://archive.ubuntu.com/ubuntu ... InRelease` stalls and zero bytes received on port 443. Two defects compounded each other:

1. [scripts/prepare-ci-apt.mjs](../../../../scripts/prepare-ci-apt.mjs) forced `https://archive.ubuntu.com/ubuntu/` and `https://security.ubuntu.com/ubuntu/` and removed `azure.archive.ubuntu.com` from `/etc/apt/apt-mirrors.txt`. Canonical does not reliably serve TLS on `archive.ubuntu.com` or `security.ubuntu.com` (APT instead authenticates every index and `.deb` cryptographically via `Signed-By` GPG keys), leaving runners stuck on a single unreachable TLS endpoint with no fallback mirror.
2. In `.github/workflows/ci.yml`, the six retried provisioning loops ran non-root `timeout -k 30 240` around commands that invoked `sudo apt-get`. When attempt 1 timed out, non-root `timeout` could not signal the root `apt-get` child, leaving an orphaned root `apt-get` holding `/var/lib/apt/lists/lock` so attempts 2 and 3 failed immediately with `Could not get lock /var/lib/apt/lists/lock`.

## Decision

Update [scripts/prepare-ci-apt.mjs](../../../../scripts/prepare-ci-apt.mjs) to keep canonical `http://archive.ubuntu.com/ubuntu/` and `http://security.ubuntu.com/ubuntu/` on HTTP (while preserving `Signed-By` GPG verification and keeping `https://ports.ubuntu.com/ubuntu-ports/` on HTTPS, which reliably serves TLS) and rewrite `apt-mirrors.txt` idempotently into a deduplicated failover list with `http://archive.ubuntu.com/ubuntu/` at `priority:1` and `https://azure.archive.ubuntu.com/ubuntu/` at `priority:2`.

Update all six retried APT provisioning loops in `.github/workflows/ci.yml` to terminate orphaned root `apt-get` processes (`sudo pkill -TERM -x apt-get`, `sleep 2`, `sudo pkill -KILL -x apt-get`) before `sudo dpkg --configure -a`, and enforce that ordering in [scripts/prepare-ci-apt-workflow.spec.ts](../../../../scripts/prepare-ci-apt-workflow.spec.ts).

## Alternatives considered

Retrying `https://archive.ubuntu.com/ubuntu/` with longer timeouts was rejected because port 443 on `archive.ubuntu.com` drops connections completely instead of responding slowly.

Using only `azure.archive.ubuntu.com` without `archive.ubuntu.com` was rejected because Azure mirror stalls previously motivated [2026-10-08-hosted-ubuntu-apt-provisioning.md](2026-10-08-hosted-ubuntu-apt-provisioning.md); pairing both under the 20-second `98-dsh-ci-network` timeout gives deterministic failover between two independent infrastructures.

## Consequences

Hosted Ubuntu APT provisioning stops hanging on Canonical's unsupported TLS port 443, automatically fails over to Azure's HTTPS mirror within 20 seconds if `archive.ubuntu.com` degrades, and never leaks an orphaned root `apt-get` lock across retry attempts.
