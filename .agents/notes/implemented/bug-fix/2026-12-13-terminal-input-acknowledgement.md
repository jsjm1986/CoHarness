# Agent Note: Report unconfirmed terminal input

Status: implemented

English | [中文](2026-12-13-terminal-input-acknowledgement.zh.md)

## Problem

A channel can close after a write leaves the client and before its acknowledgement arrives. The client cannot tell whether the terminal received the input.

## Decision

Publish a dismissible notice on the matching attachment. Keep the input out of the notice and preserve the existing write policy.

## Alternatives considered

Replaying the batch could duplicate input. Failing the terminal would interrupt subsequent input even when the attachment still has control.

## Consequences

The user can check the output before deciding whether to type again. Later writes cannot confirm an earlier batch.
