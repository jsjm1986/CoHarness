# Agent Note: Queue actions and reading position

Status: implemented

English | [中文](2026-12-13-chat-queue-and-reading.zh.md)

## Problem

A vanished row stopped a batch and repeated Enter submitted an edit more than once. A split message also gave navigation a display key it could not resolve.

## Decision

Continue after one missing item and share one in-flight guard across edit actions. Select the Turn from the original node while retaining the precise scroll anchor.

## Alternatives considered

Disabling just the button leaves keyboard submissions active. Storing only the message key loses the segment offset.

## Consequences

Failed edits remain available for retry. The navigator follows the visible message.
