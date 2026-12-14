# Agent Note: Captured byte stream ownership

Status: implemented

English | [中文](2026-12-13-captured-output-stream-identity.zh.md)

## Problem

One UTF-8 character can span writes. A persistent process also serves multiple evaluations.

## Decision

Each evaluation owns one decoder per stream. A string write or the final budget calculation finishes pending bytes.

## Alternatives considered

A decoder shared for the whole process could join bytes from unrelated evaluations.

## Consequences

Complete text enters the existing log budget. Write callbacks still settle independently.
