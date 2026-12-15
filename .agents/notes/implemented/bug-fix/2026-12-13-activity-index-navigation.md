# Agent Note: Activity jumps and inline reasoning

Status: implemented

English | [中文](2026-12-13-activity-index-navigation.zh.md)

## Problem

A partial index could send an activity jump to the first recent Turn. An answer with inline reasoning and no process row kept that reasoning visible when folded.

## Decision

Match the sequence against both ends of a Turn. Acknowledge the activity only after scrolling to its row. Use the same fold state for inline reasoning and separate process rows.

## Alternatives considered

Choosing the nearest indexed Turn can acknowledge a different event. Hiding the entire message would hide the answer.

## Consequences

A missing interval stays pending for later pages. A new request supersedes the previous one. Folding leaves the answer readable.
