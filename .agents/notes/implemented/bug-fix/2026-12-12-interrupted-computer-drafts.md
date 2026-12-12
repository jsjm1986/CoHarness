# Agent Note: Resume drafts after switching computers during a history read

Status: implemented

English | [中文](2026-12-12-interrupted-computer-drafts.zh.md)

## Problem

A browser can accept input while the selected computer prepares history. Switching away preserves the text in the document, but a single conversation without a toolbar omitted the recovery control. Opening the same row started a blank editor.

## Decision

The document retains the browser Session key alongside the original preparation. Reselecting that key on the same Runtime and computer resumes the interrupted operation with a fresh cancellation signal. Preparation rechecks access and loads the destination draft before handing off the input. Both conversation layouts expose the recovery control. A reopened draft keeps its original preparation function. The new caller observes the promise and cancellation signal of the attempt that actually ran. A later retry cannot settle the earlier call or inherit its cancellation.

## Alternatives considered

Waiting for the editor to finish loading before testing a switch would leave the editable interval untested. Matching a title or a Host-local ID could put text on another computer.

## Consequences

The document owns unconfirmed input until transfer. Closing the tab can still lose unconfirmed text. A new conversation keeps a separate reservation. The browser test holds the history response during entry and verifies recovery after a switch and a reload.
