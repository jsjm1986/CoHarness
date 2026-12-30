# Agent Note: Source updates and visitor identity on shared links

Status: implemented

English | [中文](2026-12-29-follow-file-shares.zh.md)

## Problem

A publisher may need one address for an evolving report and another for an approved copy of the same file. A visitor opening either link must stay within the original grant. In a project conversation, attributing visitor messages to the executing account misidentifies the sender. Counting each authenticated request inflates the number of visits.

## Decision

Keep a published copy per link. Only a publisher who enables updates adds a private source reference. The owning Gateway uses the publisher’s current permissions to compare metadata and fetch changed content. On retry, a complete source length can defer a transfer until space is available. The Gateway still checks actual bytes under the publisher lock and checks the source, binding, revision and grant again before publishing. A failed source check leaves the link pending while the batch continues. A failure to record the pending state or commit a publication interrupts the batch. The scheduler reports an incomplete sweep if a capacity check fails or a missing source cannot be recorded. If the batch stops on a later error, the report retains the earlier operations and codes. A failed missing-source write can lead to one attempt to save the retry status. A failed retry write ends the batch immediately. Cancellation cannot undo an active transaction. Stopping updates drops the reference while retaining the last successful copy. A late read cannot replace a fixed or revoked copy.

The viewer checks an opaque version tied to the login and reloads through the existing access checks. Version checks transfer no file and add no visits. Opening a download-only page records a visit without returning the file bytes. Conversation visits use successful admissions. A verified conversation grant supplies the sender for project messages while the project execution scope stays unchanged. A returning visitor with evidence of a prior grant can distinguish revocation, expiry and account disablement.

The browser can discard the share cookie before reloading a disconnected page. For an expired link the Gateway can also explain the denial when an unrevoked entry matches the organization, share, login kind and current login session. The match affects only the denial message. Access checks and visit counts stay independent of this lookup.

## Alternatives considered

Reading the source on every visit would tie availability to the Host and repeat work for every viewer. Inferring visits from requests would count history and status checks again. Matching only by account would disclose a previous visit to a different login.

## Consequences

The [registered link rules](2026-12-28-registered-file-sharing.md) still apply. Workspace saves at the same path include replacements and drafts. A library document must keep its identity. Missing sources stop updates. Temporary read failures leave the last copy available under the current grant. Visible previews can lose unsaved input on refresh. Earlier messages without verified sender information retain their recorded attribution.
