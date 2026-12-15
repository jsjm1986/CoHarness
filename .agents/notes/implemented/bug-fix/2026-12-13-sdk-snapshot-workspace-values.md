# Agent Note: Workspace paths in SDK fixtures

Status: implemented

English | [中文](2026-12-13-sdk-snapshot-workspace-values.zh.md)

## Problem

A workspace path containing quotes or backslashes can change the meaning of a serialized JSONL record. Dollar sequences in a replacement string can expand into matched text.

## Decision

The SDK preparations share a helper that parses each nonblank record, expands workspace tokens in string values with a literal replacement callback, and serializes the result. Prompt input expands workspace and session tokens in one pass.

## Alternatives considered

Escaping the path before a raw text replacement would also change matching property names.

## Consequences

Record boundaries and property names remain stable. JSON whitespace within records may change. Both Python preparations consume the built helper.
