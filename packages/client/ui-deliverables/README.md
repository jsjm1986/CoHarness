---
description: "Produced-files turn tail and clickable final-response file references for Web"
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-deliverables

English | [中文](README.zh.md)

File cards pass the originating Session, Runtime and file path to the document manager for fixed-version sharing. Admin policy controls downloads and sharing independently.

## Summary

The Web turn tail shows recorded workspace changes and explicit file deliveries. Each changed-file row opens its historical comparison in the shared right sidebar; delivery cards open current files through the existing authorized Workspace preview. Turns without either event retain their successful-mutation file chips. Exact paths and unique basenames in closing prose link to produced or delivered files. The Host half contributes file-reference guidance. The file card uses the theme’s error label color for native-open failures.

## Table of Contents

- [Historical review and current files](#historical-review-and-current-files)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="historical-review-and-current-files"></a>
## Historical review and current files

On touch screens, the file icon and name form a preview target separate from Open and the file menu. The review toolbar can wrap to keep its controls reachable.

Desktop apps receive a verified private copy of the current file. To edit the Workspace original, choose the file manager from the same menu.

In a browser, choose Download file from a delivery card or download the current file from review. A notice reports whether the request reached the browser. Check the browser’s downloads for completion.

The [workspace recorder](../../deliverables/workspace-changes/README.md) announces summaries with `workspace/changes`; the [present tool](../../deliverables/tool-present/README.md) records `deliverables/presented`. `deliverablesDefinition` folds these events into turn data without scanning conversation history. Mutation-location fallback retains support for tools that declare diff or edit render intent. When code comparison is hidden, a change announcement leaves the ordinary produced-file links visible unless the turn presents an explicit deliverable.

Review shows one file at a time with unified or side-by-side hunks, line wrapping, creation/deletion facts, and explicit binary or oversized states. The selected-file title uses the shared `ui-primitives` `PathLabel`: complete and left-aligned when it fits, otherwise clipped at the left with a fade that preserves trailing characters and the extension, directories subdued and the filename primary, with the complete displayed path on hover; resizing the pane updates the fade. Without wrapping, the two side-by-side columns synchronize both axes, each hunk row — including empty alignment rows — paints across its column's full scrollable width, and both columns suppress elastic edge feedback and scroll chaining while retaining native in-range scrolling. Comparisons read the recorded turn snapshots, not current file contents. The renderer limits visible comparison lines and reports truncation. A separate preview action reads the current file. The adjacent split control uses the delivery card’s native menu and refreshes the registered applications each time it opens. Completed comparisons survive recorder release and Host restart. Missing older history displays an unavailable status with an explicit retry; a failed recording displays an incomplete status without implying zero changes or assuming a storage failure. Review distinguishes missing summaries from read errors and lets the user retry either lookup in the same tab. An empty line comparison can hide a final newline difference.

Reads use the Session's runtime connection and ApiProxy authorization. The Host checks Session access and recorded paths before and after asynchronous reads. Client readers belong to the retained Session, discard cached results on connection replacement, and abort on disposal. A review resource must declare the same Session as its sidebar. Hidden tabs do not initiate comparisons.

Delivery cards preserve file descriptions and provide preview, default-application, registered-application, and file-manager actions. The menu re-queries `host.fileApplications` on each open so a handler installed after delivery still appears; the Host revalidates a chosen id against current handlers, so a stale row fails instead of silently opening the default. Native actions require an explicitly independent local Host, base runtime, loopback access, and an available desktop opener. Gateway users receive authorized previews without access to the server desktop. The manager action reveals the file on macOS/Windows and opens its containing folder on Linux, where no selection API exists. A trailing parenthesized extension is hidden only when it matches the delivered file. In compact layouts the produced files and folder actions occupy one full row below the label.

<a id="further-exploration"></a>
## Further Exploration

- [Authorized review decision](../../../.agents/notes/implemented/architecture/2026-09-23-authorized-workspace-review.md)
- [Workspace resources](../../../.agents/notes/implemented/feature/2026-09-12-cloud-workspace-file-resources.md)

<a id="model-experience"></a>
## Model Experience

### File-reference guidance

#### What the model sees

A static system-prompt section asks the model to prefer showing primary results in the final response, reserve `present` for separate file deliverables — especially Office documents, spreadsheets, and slide decks — with at most four files per call, show supporting images inline with `![alt](<path>)` and offer hover-previewable image links with `[label](<path>)` plus a companion file link for clients that cannot render images inline, keep Markdown file destinations in angle brackets, and link every mention of an existing file to its working-directory-relative or absolute path. Link labels use filenames or concise aliases, with optional line locations. Legacy inline-code references still resolve exact paths and unique basenames.

#### Token effect

One fixed guidance paragraph while the Web plugin is mounted. Summary and comparison data stay outside model requests.

#### KV Cache effect

The guidance remains unchanged throughout the plugin lifetime and is reusable across turns.

## Known Limitations and Deferred Work

- History created before durable review storage may retain an announcement without its comparison. Current files cannot reconstruct that history.
- Inline-code matching accepts exact paths and unambiguous basenames; it does not guess path suffixes or files named only in prose.
- The recorder currently captures local execution. Remote execution needs a recorder using the same remote filesystem and subprocess target.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
