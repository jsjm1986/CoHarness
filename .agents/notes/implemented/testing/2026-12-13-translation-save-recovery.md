# Agent Note: Wait for the translation settings recovery read

Status: implemented

English | [中文](2026-12-13-translation-save-recovery.zh.md)

## Problem

The [translation settings form](../../../../packages/experimental/client-ui-cot-translation/src/client/settings-form/form-model.ts) reports a failed save after the [settings scope](../../../../packages/client/ui-settings/src/client/settings-scope.ts) reloads the Host view. The browser test started waiting for the message at the click. Its visibility deadline could expire just before the read timed out, leaving a screenshot of the expected message beside a failed assertion.

## Decision

The [responsive scenario](../../../../apps/web/tests/experimental-responsive.e2e.ts) interrupts only the first translation write after the initial save. It observes the following settings read from before the click through response completion or transport failure. It then checks the exact message, the retained draft and the previously saved Host value. The retry must write the new value.

## Alternatives considered

A longer visibility timeout leaves the test dependent on transport timing. Checking only the message can miss a write that reached the Host or a retry that cleared the draft without saving it.

## Consequences

A missing recovery request fails at the request wait. A completed read with no error message fails at the visibility check. The test keeps the browser and Host timeout settings unchanged.
