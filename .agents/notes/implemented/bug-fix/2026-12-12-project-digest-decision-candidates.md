# Agent Note: Include adopted decisions in automatic project digests

Status: implemented

English | [中文](2026-12-12-project-digest-decision-candidates.zh.md)

## Problem

Decision replies use their own message source and do not enter the search index for ordinary member messages. A project with only a new adopted answer could have pending material but never reach the scheduled digest.

## Decision

Use the same decision version and adoption event joins for candidate selection and material reads. Both storage layouts require a visible project root and a recent adoption event.

## Alternatives considered

Adding replies to ordinary message search would change its meaning and could count a decision twice.

## Consequences

A new answer can trigger a digest after the quiet interval. A consumed answer stays excluded by the material receipt.
