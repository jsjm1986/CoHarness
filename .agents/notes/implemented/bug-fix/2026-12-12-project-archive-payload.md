# Agent Note: Project archive display

Status: implemented

English | [中文](2026-12-12-project-archive-payload.zh.md)

## Problem

Project events include an envelope around the fields the reader displays.

## Decision

Unwrap a single event when its type, time and sequence match the archive row.

## Alternatives considered

Changing the stored event or its API representation would also change technical details and exports.

## Consequences

Project and personal readers share the display code. Raw events stay intact.
