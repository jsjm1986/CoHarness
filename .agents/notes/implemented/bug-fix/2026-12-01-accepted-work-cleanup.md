# Agent Note: Preserve ownership of accepted background work

Status: implemented

English | [中文](2026-12-01-accepted-work-cleanup.zh.md)

## Problem

A workflow can be admitted before its recorder attaches. Reminder delivery can commit the inbox message before the task row. A job completion notice can refer to a result whose only remaining copy belongs to a reloadable tool.

## Decision

The workflow host applies the parent's delegation depth policy before starting each child and attributes progress to the returned child identity. A foreground tool joins cleanup on recording failure, and an accepted background job keeps control of cleanup until settlement.

A reminder keeps its confirmed inbox receipt in the Host until its task-row write succeeds. The storage domain joins accepted consumer work before closing its unit, and the registered backend joins the domain even during simultaneous plugin withdrawal. Reminder ownership checks use the live Agent or its durable header.

A job's authoritative registry releases the result on consuming read. A completion notice that refers the Agent to `job_output` leaves the unread result in that registry.

## Alternatives considered

**Reuse a tool-owned result buffer for later reads.** Unloading the tool can discard the only remaining payload while the job is still listed.

**Infer delivery from a failed inbox flush.** A failed response cannot determine whether the message reached durable storage.

## Consequences

An unconfirmed inbox flush or a Host exit before the task-row commit can repeat delivery. While the Host retains a confirmed receipt, retries reuse its message identity. Concurrent owner and registry withdrawal produce one removal notification per job.
