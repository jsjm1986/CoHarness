# Agent Note: Client stylesheet lifetime

Status: implemented

English | [中文](2026-12-13-client-style-lifetime.zh.md)

## Problem

A timeout can settle before a package finishes evaluation.

## Decision

Close the style handle before removing its tags. Each evaluation owns a separate handle.

## Alternatives considered

Removing only registered tags leaves the handle able to insert more.

## Consequences

Later inserts return a harmless disposer. A replacement evaluation keeps its own styles.
