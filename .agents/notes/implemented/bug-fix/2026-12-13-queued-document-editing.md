# Agent Note: Queued messages with documents

Status: implemented

English | [中文](2026-12-13-queued-document-editing.zh.md)

## Problem

Document attachments become text in prompt content while their metadata remains in the message source.

## Decision

The queue exposes no editable text for these rows. The Host rejects an edit before replacing any content.

## Alternatives considered

Reconstructing document associations by parsing the text would confuse user text with generated content.

## Consequences

The preview remains available. The original content and document references stay together.
