# Agent Note: Catalog updates and plugin controls

Status: implemented

English | [中文](2026-12-13-catalog-update-ownership.zh.md)

## Problem

Removing a package before requesting an update leaves the installer without the original selection and dependency to restore. Refreshing a component list can also hide its active filter.

## Decision

Send one installation request for the offered target with the current selection. Keep the filter available until cleared and let the input method consume Escape in the registry menu.

## Alternatives considered

A client reinstall after failure would need the old source, version and selection and could fail independently.

## Consequences

The Host keeps control of replacement and restart requirements. A Host that declines an update keeps the previous package.
