---
kind: upgrade-guide
description: Managed project profiles select from operator-approved plugin market index URLs.
---

# Approve project plugin market sources

English | [中文](guide.zh.md)

## Change

A project manager can select and order the approved sources. Host reads require approval for the exact final index URL. Existing unapproved entries remain visible and removable. Personal and standalone profiles keep the URL editor.

## Migration

1. Set `HGW_PLUGIN_MARKET_INDEXES` on each serving Gateway to a JSON array of reviewed URLs, for example `["https://market.example/index.json"]`. Use the final URL of a mirror and verify its network and publisher. An empty list authorizes zero sources.
2. Activate the matching Gateway, Runtime and Web bundle. Drain and replace the affected project Runtime generations after any approval change so they receive the new list in their launch credential.
3. Open **Index sources** as a project manager, retain or add the approved selections, and remove obsolete entries.
