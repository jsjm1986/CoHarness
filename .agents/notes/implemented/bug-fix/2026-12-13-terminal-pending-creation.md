# Agent Note: Pending terminal creation

Status: implemented

English | [中文](2026-12-13-terminal-pending-creation.zh.md)

## Problem

A saved view can precede the first allocation response.

## Decision

Keep a pending marker until allocation succeeds. Let the user resume with the original terminal ID.

## Alternatives considered

Creating a replacement automatically could duplicate a terminal that already exists.

## Consequences

Confirmed and older bindings still report a missing target.
