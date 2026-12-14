# Agent Note: Web caller cancellation

Status: implemented

English | [中文](2026-12-13-web-caller-cancellation.zh.md)

## Problem

An adapter may finish successfully after the caller cancels.

## Decision

Check the caller before dispatch and before returning success. Wait for outstanding work and release the model permit.

## Alternatives considered

Rejecting on the first cancellation signal alone would hide unfinished cleanup.

## Consequences

Late success is suppressed while release errors remain visible.
