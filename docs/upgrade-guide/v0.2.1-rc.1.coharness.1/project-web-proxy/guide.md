---
kind: upgrade-guide
description: Managed project Web fetch binds proxy tunnels to verified IP addresses.
---

# Verify destinations through project Web proxies

English | [中文](guide.zh.md)

## Change

Managed project Web fetch sends CONNECT through the configured proxy to a locally validated IP and retains the original HTTP Host and TLS identity. An exact proxy origin approved at deployment can resolve target hostnames under its own public-address policy. Each route still checks local DNS.

## Migration

1. Verify that each project proxy accepts CONNECT to IP addresses at the required HTTP and HTTPS ports. Continue to set the HTTP and HTTPS proxy routes through the deployment's normal outbound proxy configuration.
2. To retain hostname routing through an independently verified enterprise proxy, set `HGW_TRUSTED_PROJECT_WEB_PROXY_ORIGINS` to a JSON array of exact HTTP(S) origins, for example `["https://proxy.example:3128"]`. The proxy must itself resolve, check and connect only to public addresses.
3. Roll the affected project Runtime generations after changing the approved origins so each receives the current launch policy.
