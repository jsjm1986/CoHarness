# Agent Note: Observe the Windows PowerShell line editor for input readiness

Status: implemented

English | [中文](2026-12-01-windows-pty-readiness.zh.md)

## Problem

Windows console signalling can target the shell tree. A prompt or redraw alone cannot identify whether the top-level PowerShell editor is accepting input.

## Decision

ConPTY signal delivery uses the console and its root process tree. Foreground inspection reports unknown on Windows. The PowerShell backend records entry and command acceptance at the top-level PSReadLine function and assigns each entry a sequence scoped to the shell. A send can report `stdin_read` when the editor has entered a new read after accepting the preceding command.

## Alternatives considered

**Use the console root process as foreground evidence.** Its identity is unchanged during a command and during its next input wait.

## Consequences

A shell without PSReadLine confirms startup through its installed prompt and keeps the silence and timeout tiers for subsequent sends.

## Evidence

The Windows PowerShell 5.1 fixture uses the real `BashTerminalBackend`, node-pty's bundled ConPTY and the provider's process inspector. It resizes the terminal, waits on `Read-Host`, supplies the answer and confirms a return to the editor. An ordinary PowerShell background Job leaves the next command usable. A prompt repaint and a previous or another shell's sequence do not prove a new wait.
