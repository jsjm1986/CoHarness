# Agent Note: Decoding cached request images

Status: implemented

English | [中文](2026-12-13-request-cache-decoding.zh.md)

## Problem

Header metadata alone could not establish whether a cached image would decode.

## Decision

Verify the cached variant with the bounded decoder and rebuild it from the source on failure.

## Alternatives considered

A metadata check cannot verify the full image.

## Consequences

A hit now incurs decode work. The cache format stays unchanged.
