---
kind: upgrade-guide
description: Managed Runtime model discovery, Web API settings and plugin management enforce deployment-approved destinations.
---

# Managed request destinations

English | [中文](guide.zh.md)

## Change

Managed model discovery uses the provider’s saved endpoint and protocol. Gateway Runtime Web API settings that select a different endpoint require a local key and a public destination. Plugin inspection and installation use the same approved package sources and registry policy. Local archives require an unrestricted `tarball` source rule.

## Migration

1. Save managed provider endpoint and protocol changes in the organization settings before listing models with the stored credential. Use the draft’s own key when testing a new standalone endpoint.
2. Configure private Web API endpoints in the deployment’s `web-deepseek-api.baseURL`. Supply a local key for a public endpoint selected through Runtime settings. Project deployments that delegate target resolution to a validating proxy use `HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS`.
3. If managed profiles use a company package registry, list its host and port in `HGW_PLUGIN_INSTALL_SOURCES` as `registry:host[:port]`. Keep any other required forms or hosts in the same comma-separated list. Launch a new Runtime generation and verify package inspection and installation through a permitted registry.
