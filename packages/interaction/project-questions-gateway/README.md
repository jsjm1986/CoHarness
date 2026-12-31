---
description: "How a standard managed project records a business question, adopts a member’s answer, and resumes the original work."
kind: "package-reference"
---

# @deepseek-ai/dsh-project-questions-gateway

English | [中文](README.zh.md)

## Summary

A standard shared project can wait for a decision while its Runtime is stopped. Members answer through the Gateway. The next explicitly started Runtime adopts the answer in the original root Session and continues under the current permissions of the original participants and the answerer.

## Table of Contents

- [Configuration](#configuration)
- [Recovery and model input](#recovery-and-model-input)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

<a id="configuration"></a>
## Configuration

Load `@deepseek-ai/dsh-project-questions-gateway` from its package root. The package also exports its manifest and the `locale/en.json` and `locale/zh.json` resources.

The managed project composition supplies this plugin, the Gateway Session writer, the Session controller, and execution authority. The launch setting `HGW_PROJECT_QUESTIONS=on` enables `acceptNewQuestions` for newly issued business questions. Turning registration off preserves the recorded decisions, including received answers awaiting adoption. Tool approvals and existing foreground or timed questions keep their own answer handlers.

| Setting | Default | Effect |
| --- | --- | --- |
| `pollIntervalMs` | `300000` | Maximum wait between checks for a missed notification. |
| `retryIntervalMs` | `1000` | Delay after a failed query or unconfirmed write, and before the first retry of a blocked continuation. |

<a id="recovery-and-model-input"></a>
## Recovery and model input

Startup, reconnecting the authenticated execution watch, and a project decision notification all query the same durable pending records. A stopped Runtime receives no notification. On startup the Session controller restores the original root and its preset before delivery. When a plugin supplies catalog choices through `project-questions/choices`, the opening event stores them alongside the unmodified questions. A name and translated description can then appear in chat without changing the registered answer labels.

The content database adopts one answer version and its signed user message together. The Runtime publishes this message to model history only after its exact append batch succeeds. Its dedicated turn keeps ordinary inbox messages queued and combines the verified scopes when several decisions share the work. Each further model request and tool retains its usual authorization and approval checks.

If that turn needs another decision, its registered question and successful tool result hand the wait to the new question. The next answer retains all previous execution participants. An unresolved external call holds the work for review.

An interrupted model request may continue from its recorded input. If an access check stops a linked turn, its answer requires review and cannot restart the task. The first blocked continuation gets a prompt retry through the same receipt and authorization checks. If it stays blocked, the regular reconciliation interval and notifications govern further attempts. When a member stops the Agent, the Session records the pause. Once the turn has stopped, sending a new message as a project member with write access requests resumption. The new message stays queued for its own turn. An uncertain tool outcome continues to require review.

<a id="model-experience"></a>
## Model Experience

### Adopted project answer

#### What the model sees

`ask_user_question` returns the registered call and decision IDs. After adoption, the model sees the original questions, answers and author attribution in one logged user message.

#### Token effect

The answer text and its attribution contribute input tokens once. Waiting and checking notifications spend no model tokens.

#### KV Cache effect

The adopted reply extends the existing Session history. The tool schema changes when the project switches new-question registration on or off.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Only a live standard project Runtime with its original root writer can adopt an answer.
- An unverified execution scope or an unknown external tool outcome requires review before the work can continue.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

The [execution provider](../../context/gateway-execution/README.md) owns the authenticated watch. Its notification prompts a durable reread and carries no answer content.

</details>
