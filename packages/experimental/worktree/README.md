---
description: "Create and enter a retained Git worktree under the calling Session file policy."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-worktree

English | [中文](README.zh.md)

## Summary

Create or enter a checkout in the worktree pool under the Session policy. The Session records directory changes. Leaving a checkout retains its branch and files.

`enter` verifies an existing checkout in the source checkout's pool, including both Git directory references. `exit` returns the Session to its recorded source without deleting the checkout. The Web panel can explicitly request a remote base refresh. The model tools resolve only local revisions. Shared Git directories keep their existing sandbox grants.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use physical directories for the checkout pool and its parents. Linked pools and redirected branch directories are refused. `maxCleanupResults` retains the latest 256 completed archive results by default. Active attempts and readers already waiting on a revision keep their result. Creation and restoration verify the directory after checkout. An active Session also keeps a checkout when its working directory resolves to a descendant. Entering a checkout during removal waits for cleanup to finish. Automatic archive cleanup keeps checkouts with ignored or untracked files, tracked changes, or entries marked `skip-worktree` or `assume-unchanged`. Git can hide local edits to flagged entries even when its status report is empty. A nested pool's regular `.gitignore` containing only `*` and a newline is the sole ignored file allowed during cleanup.

A `worktree/cleanup` observer can pass the revision from the `scheduled` event to `cleanupOf` to wait for that attempt. Passing `null` reads its current state immediately. A failing observer is logged separately. Other observers still receive the event, and callers can still read the cleanup result or undo the archive.

Mount the service alongside `workingDirectory`, `fs`, `subprocess`, `sandbox`, `sandboxPolicy` and `sessionProjections` providers. Add the tool package when models need the operation.

When a settings provider is mounted, the `worktree` namespace persists `retainOnArchive` over the composition default. The Forge client exposes the switch on the Worktree settings card on the Plugins page. Each archive reads the accepted preference before scheduling cleanup; changing it does not affect cleanup already scheduled. Without a settings provider, the composition's live value applies.

```yaml
- name: '@deepseek-ai/dsh-experimental-worktree'
- name: '@deepseek-ai/dsh-experimental-tool-worktree'
```

`ctx.worktrees.create(agent, { name?, from?, fetch? }, signal?)` creates a new branch and checkout, then enters the canonical checkout directory through `ctx.workingDirectory.set`. `from` resolves to a local commit before creation and defaults to `HEAD`; staged, unstaged, untracked, and ignored source files are not copied. `baseCommit` reports the resolved commit object name; repository-local replacement refs still apply to the checked-out content. Checkout disables configured Git clean, smudge, and process filters without changing repository configuration. An existing branch or checkout path is an error. The returned record contains `path`, `branch`, `baseCommit`, and `repositoryRoot`.

The default checkout directory is `<current checkout root>/.agents/worktrees/<name>`. The returned `repositoryRoot` is the top-level directory of the caller’s current checkout; when it is a linked checkout, the pool is nested inside it. Generated names default to the `dsh-` prefix. The suffix uses the first eight hexadecimal digits of the first UUID in the Session id, a hyphen and four random hexadecimal digits. Without a UUID it uses eight random hexadecimal digits. The service writes a `.gitignore` containing `*` and a trailing newline only when its allocation creates the pool; existing files and ignore rules are preserved. Relative `directory`, generated `namePrefix`, executable choices, and process limits are configurable in the [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-experimental-worktree).

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

Git and directory allocation run through the mounted subprocess and sandbox providers with the calling Session's existing file policy. Creation, restoration and archive cleanup use the source checkout recorded for that operation. Under `workspace-write`, existing grants must cover both the source checkout and its Git directory. A linked checkout must point to `<common>/worktrees/<name>`, with matching `commondir` and `gitdir` files. These checks confer no permission. Changing the Session's working directory leaves its workspace root intact. Windows process confinement still ignores extra roots. Directory creation claims the destination exclusively; cancellation and failed setup can leave retained artifacts, whose path appears in the error. Service disposal aborts pending operations and waits for their settlement.

| Source | Responsibility |
|---|---|
| [`src/index.ts`](src/index.ts) | Resolve the source revision, create the checkout, and publish the new working directory |
| [`src/process.ts`](src/process.ts) | Confine literal argv, cap output, and await process termination |
| [`src/directory.ts`](src/directory.ts) | Claim the destination and initialize a newly created pool's ignore file |
| [`src/metadata.ts`](src/metadata.ts) | Check a Git registration against its source repository and existing grants |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Worktree subsystem](../../../docs/subsystems/worktrees.md) — request, result, and service reference.
- [Working directory](../../session/working-directory/README.md) — recorded Session directory and directory changes.
- [Worktree tool](../tool-worktree/README.md) — model-facing creation.
- [Subprocess](../../subprocess/subprocess/README.md) — process ownership and execution worlds.
- [Creation decision](../../../.agents/notes/implemented/feature/2026-09-13-explicit-worktree-creation.md) — retained checkouts and existing write grants.

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the worktree tool's creation result and the working-directory service's recorded Session context.

#### KV Cache effect

This package contributes no prompt text. Its consumers own the appended tool result and recorded directory context.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Retained artifacts** — leaving a worktree keeps its branch and files. Setup failures can also retain partial artifacts; removal, pruning, and branch deletion belong to the user or another consumer.
- **Remote bases** — Only an explicit panel refresh fetches a remote ref. Worktree tools use local revisions.
- **Filtered representations** — checkout skips configured filters to avoid executing repository-configured programs or triggering implicit downloads. Git LFS pointers and encrypted blobs stay in their stored representation; hydration or decryption is a separate user-controlled operation.
- **Execution requirements** — the subprocess provider must offer Git and Node in the same execution world as the filesystem provider. Git must honor `GIT_NO_LAZY_FETCH`, which Git 2.45 and the 2.39.4, 2.40.2, 2.41.1, 2.42.2, 2.43.4, and 2.44.1 maintenance releases do; older releases ignore it and proceed instead of failing, so creation can fetch missing partial-clone objects from a promisor remote. The `git --no-lazy-fetch` option would reject these releases, but it exists only in Git 2.45 and later and also rejects the patched maintenance releases. The existing sandbox must permit all checkout and shared Git metadata writes.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The sandboxed Node child supplies exclusive directory creation, which the [filesystem service](../../fs/fs/src/index.ts) does not expose, and identifies whether this service created the pool. The filesystem contract permits bare providers such as [fs-local](../../fs/fs-local/src/index.ts) to ignore `sandboxPolicy` on writes; `createIfAbsent` protects a file but neither enforces permissions nor identifies who created its directory. Keeping directory allocation and ignore-file creation under the same process sandbox as Git preserves refusal of existing checkout paths and the condition for creating `.gitignore`.

</details>
