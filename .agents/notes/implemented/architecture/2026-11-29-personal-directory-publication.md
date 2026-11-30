# Agent Note: Personal directory changes require a committed receiver acknowledgment

Status: implemented

English | [中文](2026-11-29-personal-directory-publication.zh.md)

## Problem

A personal Runtime republishes its directory after conversation or Workspace activity. One title change in 1,000 conversations across 40 Workspaces sent 261,150 bytes in a loopback HTTP request and changed 4,081 SQLite rows. A receiver can also move the directory to its computer, restore an older copy or lose a response after commit.

## Decision

The publisher starts with the existing full snapshot. A committed acknowledgment qualifies one organization, node, account, Runtime, generation and receiver version. PostgreSQL identifies its committed JSONB tuple with its transaction ID and application revision. SQLite identifies its publication by its revision and accepted publication digest. The assignment and current personal permission stay locked through the write. A delta applies only to the exact predecessor. For the central catalog, PostgreSQL qualifies the publisher and writes the delta in one implicit transaction. This releases the instance lock before the Gateway receives the acknowledgment. The ownership trigger checks committed placement if a promotion completes while the statement waits. Remounting starts a fresh full publication using the [application-owned revision sequence](../bug-fix/2026-11-01-workspace-publication-revision.md).

Changed keys carry complete rows. A removed key deletes its row. A changed Workspace carries its current ordered Session IDs. Listed keys can move to the front while other surviving keys keep their relative order. PostgreSQL retains that order for existing catalog readers. SQLite's paged projection orders rows by ID or activity and retains membership as a set. A complete publication also updates only changed SQLite rows.

## Alternatives considered

**Debouncing publication alone** reduces request frequency. Each surviving request still serializes the whole directory and rewrites unchanged records.

**Keeping a sender-only baseline** leaves the publisher unable to distinguish applied data from a lost response, a restored database or a different receiver. A scope change therefore needs an acknowledged complete publication.

**Directory timestamps and change notifications** cannot certify an independent in-place edit at the next publication. Each observation checks file revisions using the caller’s filesystem permissions. The first scan also validates the configured encoding. Comparing the opened header file with the observed revision prevents a temporary directory replacement from supplying the cached header for the restored file.

## Consequences

Old receivers continue accepting full snapshots. Duplicate row IDs require the full representation. A valid unchanged publication rechecks the receiver. A rejected base or an uncertain delta response permits one complete retry. Transient failure of that full publication schedules another attempt within the owning scope. Revocation prevents further background retries.

The Host checks source identity, versions and visibility for every observation, including a notification that names no changed Session. A personal JSONL directory allows external writers. The reader checks the directory and physical file versions even when the Runtime reports a single title change. Only a previously verified current-generation header whose file identity still matches can be reused. Project storage and predecessor generations retain their existing verification. Stable sources return only changed visible summaries and removals, and retain the same order array until a Session actually moves. The sender rereads an affected Workspace or its registry order when notified. Archive and restore refresh the named Session. Revalidating archived entries can also change a Workspace's visible membership when its directory disappears or returns. A missing source version or an unverified permissions provider requires a fresh complete observation. If a source changes during a read, its scope schedules a full observation after the publication timeout.

At 1,000 conversations the one-title change sent 429 HTTP body bytes and modified the conversation row and the receipt. These numbers cover the loopback request and the committed SQLite changes. They exclude browser traffic and database round-trip latency.
