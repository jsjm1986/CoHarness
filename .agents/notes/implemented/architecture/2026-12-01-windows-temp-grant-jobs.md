# Agent Note: Retain Windows sandbox temp grants through Job settlement

Status: implemented

English | [中文](2026-12-01-windows-temp-grant-jobs.zh.md)

## Problem

Shell, terminal and other execution plugins launch the same Windows ACL runner. Sandbox provider disposal can race the processes that still use its temporary grant.

## Decision

The sandbox provider keeps the existing shared workspace grant and stable private temp directory for each running session and workspace. A managed runner records one named Windows Job outside both writable roots before resuming its child. Registration and retirement share admission. Once retired, the control directory refuses a runner that has yet to start its child.

The owner joins Windows Job accounting before revoking the temp ACE or removing the directory. A normal runner joins its Job before acknowledging the record. During provider teardown the owner can open and drain a registered Job independently of which execution plugin started the runner.

Shell and Node PTC consumers request a private startup failure report for each launch they classify. The report remains readable through process settlement and provider teardown. The consumer releases it after reading the result, a failed spawn, or abandoned preparation.

## Alternatives considered

**Wait for the process that launched the runner.** That process can exit before the Job has finished terminating its descendants.

## Consequences

If the provider cannot establish quiescence, it retains the grant and directory. A new provider uses a fresh temp path and SID.

## Verification

The native Windows fixture runs a restricted child, checks that it can write its granted temp directory, and confirms that the separate control directory refuses a write. Retirement drains the live Job and refuses a delayed launch under the same grant. The provider test holds the Job verdict open and observes the grant until it settles. The provider chain test retires the grant before checking the startup report and confirms that the consumer can still classify and release it.
