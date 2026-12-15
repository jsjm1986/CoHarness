# Agent Note: Validate the delivered Cordis query value

Status: implemented

English | [中文](2026-12-13-cordis-inspect-input.zh.md)

## Problem

A read-only query could validate an empty object and pass null to its provider.

## Decision

Default only an omitted input to an empty object. Pass the validated value to the Host handler or the Client request.

## Alternatives considered

Replacing null for both calls would make a method accepting null impossible to query with that value.

## Consequences

Methods requiring objects can reject null before dispatch. Existing queries without input retain the empty object default.
