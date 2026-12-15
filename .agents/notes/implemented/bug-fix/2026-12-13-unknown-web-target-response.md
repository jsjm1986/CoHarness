# Agent Note: Represent missing HTTP response details explicitly

Status: implemented

English | [中文](2026-12-13-unknown-web-target-response.zh.md)

## Problem

A fetch provider can return page text without reporting the final address or HTTP status. A successful call to the provider supplies neither of those facts about the target.

## Decision

Use null for each unreported response field. The fetch tool retains the requested address and page text and only shows an HTTP response summary when it has the necessary fields.

## Alternatives considered

Substituting the requested address and status 200 would turn missing observations into claims about redirects and the response.

## Consequences

Consumers handle absent fields independently. Providers that observe both fields retain their existing presentation.
