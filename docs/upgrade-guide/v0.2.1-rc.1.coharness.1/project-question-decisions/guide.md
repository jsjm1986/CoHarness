---
kind: upgrade-guide
description: "Deploy compatible Gateway and Session readers for offline answers in standard shared projects."
---

# Upgrade shared projects for offline answers

English | [中文](guide.zh.md)

## Change

A new shared-project business question records its original Session and tool call. Members with current write access can answer while the Runtime is stopped. The answer becomes model-visible when the current writer commits it to that Session. Existing foreground questions, tool approvals, plan reviews, personal workspaces and steward projects keep their existing interaction rules.

Session readers must recognize the required `project-question/opened` and `project-question/continuation` events. An adopted `user/message` identifies the decision version and responder. Existing Session generations remain readable with the matching software. An older reader refuses a Session containing an unknown required event.

## Migration

1. Set `HGW_PROJECT_QUESTIONS=off` during a rolling upgrade. Deploy the matching Gateway, Runtime plugins, Web client and Session readers on every project-owning node. Apply governance migration `150_project_decisions.sql` and node-content migration `019_project_decisions.sql` through the usual migration command for each storage layout.
2. On an upgraded canary node for each layout, set `HGW_PROJECT_QUESTIONS=on` and roll its Runtime through the normal lifecycle. Open a question, stop its Runtime, submit an answer, then explicitly start the Runtime. Check that the original Session contains one attributed answer and that the project reports it as adopted.
3. Set `HGW_PROJECT_QUESTIONS=on` for normal service and use the usual Runtime rollout. To suspend new registrations, set it to `off` and retain the compatible Gateway, writer and readers for existing decisions. Preserve all committed Session generations through rollback and recovery.

See the [Gateway operator reference](../../../../gateway/README.md#project-handoff).
