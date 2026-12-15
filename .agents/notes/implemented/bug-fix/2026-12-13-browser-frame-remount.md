# Agent Note: Preserving tab history on remount

Status: implemented

English | [中文](2026-12-13-browser-frame-remount.zh.md)

## Problem

A tab keeps its navigation state when another tab replaces its iframe. The next iframe can load the same revision again.

## Decision

Identify the first load of each iframe while continuing to check the origin and revision on every load.

## Alternatives considered

Counting loads by revision alone treats a remount as internal navigation.

## Consequences

Subsequent loads in a live frame still mark the address unknown. A saved checkpoint still requires explicit restoration.
