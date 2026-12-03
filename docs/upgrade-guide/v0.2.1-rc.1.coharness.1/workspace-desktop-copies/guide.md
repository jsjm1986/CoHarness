---
kind: upgrade-guide
description: "Opening a local workspace document in a system application now edits a private copy."
---

# Opening local workspace documents

English | [中文](guide.zh.md)

## Change

The local Host hands the system application a verified copy of the selected workspace document. Saving changes in that application changes the copy. Documents that refer to neighboring workspace files require their original directory.

## Migration

1. To edit the original or open a document with relative assets, reveal it in the file manager and open it there. Save a change and check that the workspace shows it.
2. Clients using `host.openPath` for in-place edits should request `action: 'reveal'`. Keep the ordinary open action for viewing a copy.
