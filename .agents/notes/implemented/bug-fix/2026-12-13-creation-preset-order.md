# Agent Note: Ordering preset selections and session creation

Status: implemented

English | [中文](2026-12-13-creation-preset-order.zh.md)

## Problem

A creation notification may arrive after the user has selected another preset and received confirmation.

## Decision

Treat creation metadata as initial values. Mark confirmed selections explicitly when applying or replaying incremental updates.

## Alternatives considered

Client arrival times cannot establish the order in which the host accepted those changes.

## Consequences

A late notification can still supply missing fields. Confirmed selections can replace earlier choices.
