---
kind: upgrade-guide
description: "Keep the complete platform Runtime wheel set for offline SDK installation."
---

# Carry the Python Runtime wheel set

English | [中文](guide.zh.md)

## Change

Each platform now has four Runtime wheels. The SDK pins the executable distribution, and the executable distribution pins the matching Office, tools, and Python wheels. Installation from an index resolves the dependencies automatically.

## Migration

For an offline wheelhouse or private mirror, copy the SDK wheel and all four same-version Runtime wheels for each platform you provision. Include the SDK's third-party Python dependencies as usual. Install from the complete wheelhouse.

```sh
python -m pip install --no-index --find-links ./wheelhouse deepseek-harness-sdk
```
