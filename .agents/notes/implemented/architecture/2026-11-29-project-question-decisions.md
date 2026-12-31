# Agent Note: Offline decisions belong to their original project Session

Status: implemented

English | [中文](2026-11-29-project-question-decisions.zh.md)

## Problem

A shared project can outlive its executing process. A member needs a durable answer receipt while that process is stopped. The execution authority, original tool call and running work belong to the originating Session. Two members can answer the same question, permission can change, and the writer can disappear after its database commits.

## Decision

The question plugin registers each new business question in the original Session. Its owning content database commits the declaration and versioned project entry together. Both member interfaces submit an observed version and operation ID to that owner. The winning submission records its author. Withdrawal by the current answerer, or a reasoned invalidation by a root manager when the answerer loses eligibility, reopens the question at a new version. The owner retains prior operation receipts.

The current Runtime writer locks the decision and rechecks the original execution contributors and answerer. One transaction appends the attributed user message, stores its Session sequence and records its execution input. The Agent continues only after commit. The continuation identifies the exact turn that used that answer. Recovery consults its actual model and tool events. An unrecorded tool outcome that may have affected the outside world requires review. A project restored after disaster keeps its historical conversations isolated.

## Alternatives considered

**Start the Runtime to accept each answer.** This makes member submission depend on process availability and can override an explicit stop. The Gateway already owns authenticated member access and the project stores the decision.

**Queue the answer as an ordinary chat message.** A queued message can be claimed before another member withdraws the decision. A failed acknowledgement can create another continuation, and the input can acquire execution authority before its decision is valid.

## Consequences

A completed tool step can still leave a project waiting for a member. Chat uses the same question card in both spaces, outside step and turn folding. Project answers go directly to the Gateway with the observed version and operation ID. Only a member can request a receipt check, which reuses that ID and answer. It opens the latest turn’s forms automatically and loads older forms on demand to avoid fetching the whole history. Each load uses the verified member and exact Runtime, Session, decision and call. During reconnection the card removes the form. It can restore unsent input from memory only when the Gateway returns an editable form at the same address and version. Closing the conversation discards this local draft. Restoration never submits it. A receipt identifies the committed operation even if another member has since replied. The card verifies the operation, actor and committed version separately from the latest decision, which alone determines the available actions. A pending review suspends automatic continuation even while the question is open. Historical decisions retain attribution and adoption, and their previous continuation state no longer describes a live task.

Cordis publishes the project question service before its policy fields are initialized. The tool refreshes on the next microtask in an active fiber so a queued notification cannot register a tool during unload.

The Session records a member's stop on the linked turn. A fresh admitted project message requests resumption after that turn closes. A policy hook abort ends automatic use of the linked answer even when every dispatched call has settled. The Gateway keeps the receipt for review. The Host permits a separate user task if all tool outcomes are known. A blocked continuation gets one prompt retry with current authority, then uses the regular reconciliation schedule. Each content store repairs an older review status only when the recorded closure and absence of tool evidence establish that the linked attempt can be reconsidered.

A running project negotiates `?projectQuestions=1` on its existing authenticated execution watch. It receives a payload-free hint after commit. Startup, reconnection and a bounded fallback query reconcile the same durable state. A lost acknowledgement can be recognized by the writer even after membership changes. Unrelated inbox messages stay queued while the original work waits. Only the adopted version joins the project journal. The [foreground question decision](../bug-fix/2026-11-02-foreground-question-ownership.md) governs live approvals and existing foreground questions.

The [project question plugin](../../../../packages/interaction/project-questions-gateway/README.md) and [upgrade guide](../../../../docs/upgrade-guide/v0.2.1-rc.1.coharness.1/project-question-decisions/guide.md) describe deployment and compatibility.
