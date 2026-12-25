---
description: "Private content-addressed DSH_HOME attachment storage"
kind: "package-reference"
---

# @deepseek-ai/dsh-attachment-local

English | [中文](README.zh.md)

The private local implementation of [`@deepseek-ai/dsh-attachment`](../attachment). Objects land at `<DSH_HOME>/attachments/v1/objects/<sha256-prefix>/<sha256>` and are addressed by an opaque `sha256:` id. Every publication proves the current home and its ancestor entries durable. Writes use private staging, a synced temporary file, an atomic exclusive hard link, and directory syncs on POSIX. Windows relies on filesystem metadata journaling.

Admission accepts at most 20 images and 200 MiB of encoded source bytes per message. Each source can use up to 50 MiB, 64,000,000 pixels, and 65,535 pixels per side. Normalization applies EXIF orientation, removes metadata and color profiles, and produces a single-frame 8-bit sRGB/sRGBA image. It applies `normalizedImageMaxPixels` (2048 × 2048 pixels by default) and then `normalizedImageMaxDimension` (8192 pixels on the long edge). A clean PNG, JPEG, or WebP within those limits and `normalizedImageMaxBytes` (4 MiB by default) can pass through byte-identically. Re-encoding tries WebP for alpha sources and JPEG for opaque sources, both at qualities 85, 75, and 60. When the byte target is unreachable, the smallest ladder output is kept. `saveImages` prepares and verifies every image before starting ordered publication.

Request versions live under `<DSH_HOME>/cache/attachments/request-images/` with the default cache location. `readImageRequest` accepts the dimensions and byte target selected by the route and scales without enlargement. Its identity includes the attachment id, dimensions, transform version, byte target, and encoder settings. Re-encoding uses the fixed quality ladder, and metadata is checked when reading a cached variant. Concurrent requests for one variant share work within a provider. A caller can cancel its own wait; shared work stops when its last waiter cancels. A cache hit must decode within the selected bounds. If it fails, the provider rebuilds the variant from the original.

Each request variant has a soft encoding target and a hard byte limit. If no quality fits the limit, encoding repeats at a smaller resolution while preserving the aspect ratio. A 1×1 candidate above the limit fails with `IMAGE_REQUEST_TOO_LARGE`.

`DSH_HOME` resolves through the shared path policy: explicit config, `$DSH_HOME`, then `~/.dsh`. Session logs contain only the reference and verified metadata, never this host path. `readImage` forwards optional cancellation into the filesystem read, observes it around verification, and preserves it instead of wrapping it as `ATTACHMENT_READ_FAILED`.

The FIFO compression limiter bounds simultaneous normalization and request transformations per provider. `imageCompressionConcurrency` ranges from 1 through 8 and defaults to 2. Unload refuses new image processing and waits for admitted preparation, publication, and cache work. File attachment reads withhold chunks that would exceed the recorded length and verify the digest at EOF.

## Summary

Store images and generic file attachments durably below `DSH_HOME` on the machine running DSH. Images are validated, normalized for model requests, and cached per route; generic files are preserved byte-for-byte without admission limits. Identical bytes are stored once even when uploads use different display names, reads verify file length and content, and admitted images remain readable if limits later tighten. The shipped `dsh` composition uses this package without configuration. Objects remain local to one machine and are never deleted automatically.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through request descriptors. A mapped execution filesystem lets the model see each image's identity, dimensions, media type, read-only process path, writable-copy extension, and normalization warning alongside the request bytes. Generic files project as text handles naming their identity and read-only process path; when no mapping exists, the handle states that the execution environment cannot read the file.

#### KV Cache effect

Normalization and request projection are deterministic. An unchanged attachment and route policy reuse identical cached request bytes on later turns; execution-world path mapping can change descriptor text without changing those bytes or their `variantId`.

## Known Limitations and Deferred Work

- Managed launches with `DSH_MANAGED_DATA_MANIFEST` register the resolved `attachments/v1` directory before data writes. An invalid inventory refuses initialization; [inventory and backup rules](../../util/managed-data/README.md) govern retained roots and deployment approval.
- The request cache defaults to 128 MiB, 512 entries, and seven days of idle retention. Configure these limits using `requestImageCacheMaxBytes`, `requestImageCacheMaxEntries`, and `requestImageCacheTtlMs`. Providers sharing the same cache serialize publication and evict the least recently used variants. `requestImageCacheSweepIntervalMs` controls idle cleanup, which defaults to 15 minutes. Variants remain usable when caching is unavailable or a variant exceeds the disk budget.
- The local backend assumes the host and provider adapter share this filesystem service.
- Animated GIF sources keep only their first frame; animation is outside the version-one image contract.
- The normalization and request encoders are pinned by the installed sharp/libvips build; an encoder or transform-version upgrade re-addresses future normalized attachments or request variants while existing objects stay valid.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
