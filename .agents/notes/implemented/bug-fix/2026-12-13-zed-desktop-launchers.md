# Agent Note: Zed desktop launchers on Linux

Status: implemented

English | [中文](2026-12-13-zed-desktop-launchers.zh.md)

## Problem

A Flatpak desktop entry identifies Zed through fixed arguments. The executable alone identifies the wrapper.

## Decision

Recognize direct Zed entries and a limited set of Flatpak launch arguments for dev.zed.Zed. Keep the workspace path as a separate argument.

## Alternatives considered

Interpreting an arbitrary desktop command line would expand the launch surface beyond known editors.

## Consequences

Unrecognized wrapper forms stay out of the menu. No shell interprets the path.
