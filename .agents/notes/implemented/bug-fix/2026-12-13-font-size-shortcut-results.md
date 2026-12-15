# Agent Note: Font size shortcut results

Status: implemented

English | [中文](2026-12-13-font-size-shortcut-results.zh.md)

## Problem

A shortcut requests up to three changes. A successful final preference write can hide an earlier missing value.

## Decision

Compare the requested sizes with the accepted settings after all pending writes settle. List each unconfirmed size beside the font controls until its value is confirmed.

## Alternatives considered

A single combined write would require changing the account endpoint, which accepts one field per request.

## Consequences

Saved sizes remain in effect and the notice identifies which values need attention. The underlying operations remain independent.
