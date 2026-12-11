---
kind: upgrade-guide
description: "Gateway-managed remote desktops resolve endpoint credentials in the node Gateway credential store."
---

# Provision managed remote-desktop credentials on the Gateway node

English | [中文](guide.zh.md)

## Change

Endpoints with `passwordRef` in a Gateway deployment read the reference from the Gateway service account's credential store. Deployments that supplied a reference only to a personal or project Runtime must provision it for the node Gateway. Standalone Web profiles use their own credential store.

## Migration

1. In Admin → Remote Desktop, identify the `passwordRef` for each managed endpoint on each computer.
2. Provision each existing reference under `refs` in the Gateway service account's `$DSH_HOME/.credentials.yaml`. Use `~/.dsh/.credentials.yaml` under that service account when its Gateway process has no `DSH_HOME` override.
3. Activate the Gateway and Runtime release together. From a Session with an existing grant, confirm the attachment and verify that the desktop displays a frame.
