# Agent Note: Verify the master push for a CoHarness release tag

Status: implemented

English | [中文](2026-12-13-coharness-master-ci.zh.md)

## Problem

The `all checks passed` job only aggregates pull request results. GitHub skips it on every master push, so a successful merged commit could never pass tag verification.

## Decision

The tag workflow selects the latest `ci.yml` push to `master` for the exact commit before checking its outcome. Each required Gateway, browser and Windows job must have one completed success. The workflow test expands the push matrices and compares their names with the release verifier.

## Alternatives considered

Selecting the most recent successful run can conceal a newer failed run. Trusting the overall conclusion alone admits skipped jobs.

## Consequences

A missing or incomplete run blocks packaging. Changes to the master job names or matrices must update the verifier. Pull request checks keep their existing scope.
