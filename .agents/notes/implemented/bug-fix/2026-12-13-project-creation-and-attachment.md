# Agent Note: Project creation and Workspace attachment

Status: implemented

English | [中文](2026-12-13-project-creation-and-attachment.zh.md)

## Problem

A project ID can arrive before the next project list is available. A newly published blank Session can also lack a confirmed Workspace.

## Decision

Retain a project creation receipt until the verified list contains that project or the user closes the dialog. Retry reads the list. Retain published blank Sessions separately from the Workspace hint.

## Alternatives considered

Repeating creation can create another project. Reusing a failed attachment target presents an unconfirmed grouping.

## Consequences

The user can recover a newly created project without a second write. Successful attachments still preserve the Workspace of a blank Session.
