# Agent Note: Session approval messages

Status: implemented

English | [中文](2026-12-13-session-approval-messages.zh.md)

## Problem

Automatic rejection and a declined prompt share one recorded outcome.

## Decision

File tools read the session policy to explain denials and distinguish automatic rejection.

## Alternatives considered

A separate recorded outcome would require log readers to recognize a new value.

## Consequences

The stored outcome and approval routing stay unchanged. Session policy affects only the guidance.
