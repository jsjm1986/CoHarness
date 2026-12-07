# Agent Note: Fix macOS x64 Python wheel target, PTC control write barrier, mixed browser-test scope, and PyPI action pin

Status: implemented

English | [中文](2026-12-07-ci-master-macos-wheel-ptc-write-barrier-and-scope-polish.zh.md)

## Problem

Four remaining CI and runtime issues kept `master` red or widened routine pull-request lanes:

1. `ci-master.yml` failed on `python runtime / macOS and Linux ARM64 / node24-macos-x64` because `sherpa-onnx-darwin-x64@1.13.8` shipped `sherpa-onnx.node` compiled with Mach-O `minos 15.0` while the Python runtime wheel claims `macosx_14_0_x86_64`.
2. `packages/ptc-runtime/ptc-runtime-node/tests/persistent.spec.ts` intermittently lost `'before stop'` logs on Windows when an evaluation entered a synchronous infinite loop immediately after a prior evaluation's response: on Windows overlapped named pipes (`uv_pipe_t`), the prior `stream.write` callback can still be pending (`WritableState.writing === true`) when the next `run()` arrives, trapping subsequent `console.log()` frames in Node's user-space write buffer before `while (true) {}` freezes the child event loop, while `abort` also raced the out-of-band `entered-loop` file against `handle.control`.
3. Pull requests modifying both a scoped runtime/UI package (such as `packages/client/ui-goal/src/**`) and its registered browser scenario or committed golden under `apps/web/tests/` fell back to `coverageMode: 'full'` even though `vitest.config.ts` never loads `.e2e.ts` scenarios or `apps/web/tests/snapshots/**`.
4. `.github/workflows/python-release.yml` referenced `pypa/gh-action-pypi-publish@release/v1` via a mutable branch ref on jobs with `id-token: write`.

## Decision

1. Upgrade `sherpa-onnx-node` from `1.13.8` to `2.0.3` in `packages/experimental/speech-to-text-sensevoice/package.json` and `pnpm-lock.yaml`, keeping the `OfflineRecognizer`/`Vad` API, Apache-2.0 licensing, `manylinux_2_28` glibc ceiling (`<= GLIBC_2.17`), and `macosx_14_0` deployment target (`darwin-x64` `minos 10.14`/`10.15`, `darwin-arm64` `minos 11.0`).
2. Expose `createProcessRpcChannel` with a `whenWritableIdle()` barrier in `packages/ptc-runtime/ptc-runtime-node/src/rpc.ts` and await it at the start of `run()` in `packages/ptc-runtime/ptc-runtime-node/src/process.ts` so every evaluation begins with an idle control stream; synchronize `persistent.spec.ts`'s `abort` case on control-channel log observation and add a deterministic in-process regression test in `persistent-process.spec.ts`.
3. Treat `isWebBrowserScenarioOrGoldenPath(path, policy)` as coverage-neutral inside `scripts/ci-pr-scope.ts`'s scoped-package check when at least one scoped package file is changed, while preserving `coverageMode: 'full'` for `.spec.ts` unit tests, shared test helpers, unregistered `.e2e.ts` files, and `AGENTS.md`, and adding round-trip tests through `requiredPrJobs`.
4. Pin `pypa/gh-action-pypi-publish` in `.github/workflows/python-release.yml` to commit SHA `7245906fb61fa33a13554f9d5fb856fe61758086` (`v1.14.3`) and enforce a 40-character SHA in `scripts/ci-workflow.spec.ts`.

## Alternatives considered

Raising the macOS wheel tag to `macosx_15_0_x86_64`, downgrading `sherpa-onnx-node`, or stripping the voice addon from the runtime wheel would either drop macOS 14 Intel support or remove functionality that `sherpa-onnx-node@2.0.3` preserves cleanly.

Only raising `timeoutMs` in `persistent.spec.ts` without adding the `whenWritableIdle()` barrier in `process.ts` would leave logs trapped indefinitely in `WritableState.buffered` whenever Windows IOCP delivers the next `run` request before the previous response's `WriteFile` completion callback.

## Consequences

`ci-master.yml` builds and validates `node24-macos-x64` against `macosx_14_0_x86_64` with SenseVoice intact; retained Node PTC evaluations flush prior control writes before starting synchronous user code; UI PRs that also update their browser scenarios or goldens keep scoped V8 coverage without losing browser verification; and PyPI OIDC publishing uses an immutable action commit SHA.
