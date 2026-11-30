# Agent Note: Browser and host performance diagnostics

Status: implemented

English | [中文](2026-11-30-browser-and-host-performance-diagnostics.zh.md)

## Problem

Gateway latency snapshots describe server work. Operators also need to see browser delays, filesystem headroom, and the direction and uncertainty of clock offsets between computers.

## Decision

The Deployment diagnostics screen reads the serving Gateway's release or state volume on demand. Comparing a selected node's wall time to the entry Gateway uses two concurrent requests. Browser monotonic request intervals bound each wall-clock reading. The difference is marked when the bounds exclude zero.

The served Connection policy samples a configurable fraction of documents. Web boot and browser resource timings populate a bounded batch of fixed operation names and rounded durations. Resource entries count only when a readable response status verifies a 2xx result, so an aborted or failed request cannot report a successful operation. The same-origin entry Gateway validates the whole batch and aggregates each category in memory. A report describes activity past the entry Gateway and belongs to the authenticated account independently of Runtime placement. The browser defers submission and releases its observer with the document.

## Alternatives considered

**Poll each computer or infer wall time from connection heartbeats.** This adds ongoing requests and gives slow network paths ambiguous readings. An on-demand pair of observations provides a usable range without background traffic.

**Capture request details or store individual latency samples.** Fixed categories and histograms answer the latency question with bounded memory and without request identifiers.

## Consequences

The clock comparison is diagnostic and has no role in authorization or leases. Volume capacity describes the Gateway release or state filesystem. Browser resource measurements end when the observed request completes. They represent sampled traffic, and their percentiles are histogram bucket bounds.
