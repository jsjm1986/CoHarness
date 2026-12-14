# Agent Note: Preserving the UTF-8 byte order mark

Status: implemented

English | [中文](2026-12-13-utf8-editor-preamble.zh.md)

## Problem

A text decoder removes the leading mark before matching. Writing only the edited text loses that mark.

## Decision

Track the mark independently of normalized text and include it in predicted file sizes. A move with no edits preserves the source bytes.

## Alternatives considered

Including the mark in hunk matching would change which first lines match.

## Consequences

The initial line keeps its existing match semantics. Subsequent operations budget for the encoded result.
