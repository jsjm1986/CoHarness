# Agent Note: 释放转写响应读取器时保留原始错误

Status: implemented

[English](2026-12-16-sensevoice-response-cleanup.md) | 中文

## Problem

转写结果超过字节上限后，取消剩余响应可能失败。如果清理时等待取消操作，取消失败会覆盖原始错误，读取器也无法释放锁。

## Decision

仅在超过字节上限并提前停止读取时取消剩余响应。取消失败时仍报告超限错误。无论读完、读取失败还是提前终止，都在独立的 `finally` 块中释放锁。

## Alternatives considered

仅释放锁会让超限响应继续产生数据。读取失败后再取消已经出错的流，也会多出一次报错的机会。

## Consequences

调用方可以区分响应超限和读取失败。字节上限、转写格式和工作进程生命周期保持不变。
