---
description: "Restart interrupted Sessions only with explicit approval or a verified, unused first input."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-session-auto-resume

English | [中文](README.zh.md)

## Summary

An independent local Host can show a recovery card on startup. The supplied profile omits the plugin. To enable it, add [the patch](cordis.patch.yml) to the Web profile. Remove the patch to disable recording and recovery.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
  - [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Both `policy` and `unsettledPolicy` default to `ask`. Choose `off` to discard matching markers, or `resume` to enable the automatic path after an orderly shutdown. The default settling period is 60 seconds. At most two Sessions are restored concurrently, and the card offers individual choices for up to ten Sessions. Configure `settleMs`, `concurrency` and `selectionLimit` to change those limits.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

The Host records the message ID only when disposal precedes the first model request. Automatic recovery checks the stored turn again and durably consumes that permission before enqueuing a continuation. A prior request, a tool call, a crash or an unrecognized event leaves the decision to you. Inspect any external work before continuing manually. A missing marker stops delivery. Any change to the Session log while recovery records the attempt requires another decision.

-----

<a id="model-experience"></a>
## Model Experience

### Continuation request

#### What the model sees

Each Session the service resumes receives one `user/message` with source `{ kind: 'session-auto-resume' }` after agent-loop resume has closed the interrupted Turn and answered its unfinished tool calls with error results.

##### Continuation message

```markdown
The Harness was restarted while you were working in this session. The user wants you to continue the previous work. Review the conversation, check the outcome of any interrupted tool calls before repeating them, and continue from where you stopped. Subagents that were running were interrupted too and will not reply on their own; continue them or delegate again if you still need their results.
```

#### Token effect

The message adds about 80 input tokens to the resumed Session and starts one new Turn, whose requests send the whole retained history like any other Turn.

#### KV Cache effect

The message is appended after the existing history, so the prefix stays reusable; the system prompt and tools of the resumed Agent may differ from the interrupted process when its configuration changed, which invalidates reuse from that point.

## Known Limitations and Deferred Work

- **Managed runtimes** — Recovery is unavailable on collaboration and execution-authority Hosts. Seeded Sessions, SSH Sessions and subagents cannot resume automatically.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
