---
kind: upgrade-guide
description: Runtime startup requires supervisor settings from the launching environment and systemd credential sources in executor-compatible paths.
---
# Runtime startup inputs

English | [中文](guide.zh.md)

## Change

The CLI, ACP demo and JSON-RPC demo reject launch settings such as `HGW_*`, `CREDENTIALS_DIRECTORY`, `COMSPEC`, `ZDOTDIR` and `npm_config_registry` from discovered `.env` files. The JSON-RPC demo also requires `DSH_CORDIS_CONFIG` to come from the launcher. A regular workspace credential such as DEEPSEEK_API_KEY keeps its existing precedence. On Linux, Gateway validates systemd paths before launching a Runtime. Interior spaces in mount paths and literal percent signs are preserved. The systemd 255 executor requires credential source paths without spaces or backslashes.

## Migration

1. Move any affected settings from the workspace or Harness-home .env into the environment that launches the CLI or demo. Start the same profile again and check for its normal readiness output.
2. On systemd hosts, keep Gateway credential source directories free of spaces and backslashes. Mount paths can contain interior spaces. Use names without quote marks, backslashes, trailing spaces or control characters. Restart the affected Runtime and verify that it reads its assigned working directory and policy files.
