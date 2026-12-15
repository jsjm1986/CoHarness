# Agent Note: Live profile defaults for plugin markets

Status: implemented

English | [中文](2026-12-13-plugin-market-inherited-indexes.zh.md)

## Problem

Capturing index URLs during Settings registration kept an outdated default after a profile update.

## Decision

Store the optional override in Settings and resolve an absent list against the current profile at read time. Apply the same rule when checking existing sources during an edit.

## Alternatives considered

Comparing list contents cannot distinguish a deliberate override equal to the previous default. Copying the new default into user settings would overwrite user choices.

## Consequences

Explicit lists, including empty lists, survive profile changes. Resetting a list resumes inheritance. URL validation and operator approval still apply.
