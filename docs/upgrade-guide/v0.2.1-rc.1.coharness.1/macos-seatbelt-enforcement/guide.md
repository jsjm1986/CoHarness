---
kind: upgrade-guide
description: The macOS Seatbelt provider reports partial file-write enforcement in confined modes.
---

# macOS Seatbelt enforcement

English | [中文](guide.zh.md)

## Change

Confined Seatbelt commands report `sandbox.enforcement: 'partial'`. The profile governs writes by the command and its children. External services have their own file permissions.

## Migration

1. Check callers that consume the enforcement field on macOS. Display partial enforcement or reject it where the caller requires full confinement.
2. Run the existing confined task to confirm its file-write behavior and reported enforcement.
