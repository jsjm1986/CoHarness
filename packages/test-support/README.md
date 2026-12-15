---
description: "These packages support repository development, tests, and examples rather than product APIs. Their compatibility follows the development need they serve."
kind: "package-group"
---

# test-support/ — development and test infrastructure

English | [中文](README.zh.md)

These packages support repository development, tests, and examples rather than product APIs. Their compatibility follows the development need they serve.

| Package | Role |
|---|---|
| [`agent-loop-testkit/`](agent-loop-testkit/README.md) | Mounts shared prerequisites for AgentLoop tests |
| [`client-runtime/`](client-runtime/README.md) | Runs client slot tests in jsdom with the production slot registry and renderer |
| [`loader-smoke/`](loader-smoke/README.md) | Launches Loader-composed applications for smoke tests |
| [`llm-mock-server/`](llm-mock-server/README.md) | Provides a deterministic OpenAI-compatible fault server |
| [`llm-replay/`](llm-replay/README.md) | Replays recorded model responses for keyless tests and demos |
| [`remote-mock/`](remote-mock/README.md) | Simulates Host responses and streams for Remote tests |
| [`session-snapshot/`](session-snapshot/README.md) | Provides the recorded-session snapshot suite and protocol adapters |
| [`tool-testkit/`](tool-testkit/README.md) | Helps tests define and run tools without starting an Agent turn |

A package moves out of `test-support/` when it gains a product contract and product consumers.

## Summary

The test-support group gives repository tests deterministic, keyless ways to exercise the real product. It includes Loader application harnesses, session-log snapshot adapters, a replay LLM plugin, and a scriptable OpenAI-compatible fault server. Each package is support-tier infrastructure; a package moves out of this group when it gains a product contract and product consumers.
