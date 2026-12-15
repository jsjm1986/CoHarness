# Agent Note: Ordering project name reads

Status: implemented

English | [中文](2026-12-12-project-name-read-order.zh.md)

## Problem

A delayed result could replace or clear a more recent project name.

## Decision

Track the current request for each project within the verified membership revision.

## Alternatives considered

One global request counter would discard unrelated projects in an overlapping batch.

## Consequences

A current failure still hides the name and path. Completed requests release only the entries they own.
