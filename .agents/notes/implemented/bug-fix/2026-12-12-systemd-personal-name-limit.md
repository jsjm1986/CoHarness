# Agent Note: Personal service account length

Status: implemented

English | [中文](2026-12-12-systemd-personal-name-limit.zh.md)

## Problem

A valid login could exceed the unit renderer’s account limit after adding the Linux prefix.

## Decision

Validate the prefixed name before saving a user or reserving a personal Runtime on the destination node. Use the renderer’s name rule.

## Alternatives considered

Truncation could assign two users the same account. Shortening all logins would restrict the local launcher unnecessarily.

## Consequences

The systemd launcher accepts up to 23 characters before the prefix. Existing paths and service names stay unchanged.
