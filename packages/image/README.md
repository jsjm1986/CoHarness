---
description: "Create and edit images in a conversation through image models that people, projects, and administrators configure."
kind: "package-group"
---

# image/ — image generation

English | [中文](README.zh.md)

Create and edit images in a conversation through image models configured beside the chat models.

| Package | Role | ctx key |
|---|---|---|
| [`image-generation/`](image-generation/README.md) | Model choice, request formats, one governed request per image | `ctx.imageGeneration` |
| [`tool-image-generation/`](tool-image-generation/README.md) | The `generate_image` tool | registers on `ctx.tools` |

The [Web UI](../client/ui-image-generation/README.md) shows the images and edits the model choice. The [subsystem reference](../../docs/subsystems/image-generation.md) lists the request formats and types.

## Summary

The `image/` packages let a conversation create an image, change it in later messages, and follow reference images. An image model is an ordinary model entry whose purpose is image generation, so personal, project, and organization ownership, access grants, keys, and usage records work as they do for chat models. The model adapter sends the request in the format its provider serves.
