# Agent Note: Manifest fields used by the market index

Status: implemented

English | [中文](2026-12-13-market-manifest-precedence.zh.md)

## Problem

The index can lose malformed compatibility declarations by treating them as absent.

## Decision

Validate the same fields as app boot in the same order and send errors to the version warning path.

## Alternatives considered

Checking every peer even with an explicit engine range would reject releases accepted by the runtime.

## Consequences

This affects catalog generation only. Installation and runtime checks retain their rules.
