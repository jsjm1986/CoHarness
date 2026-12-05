---
kind: upgrade-guide
description: Steward SQL reads and previews require a dedicated PostgreSQL login for their organization.
---
# Steward SQL reader login

English | [中文](guide.zh.md)

## Change

Steward reads and `dry_run` plans authenticate to PostgreSQL with an organization-specific login. Its grants cover operational metadata. PostgreSQL filters those relations by organization. Approved writes continue through the existing audited transaction. With Steward enabled and the reader absent or invalid, reads and previews return `steward-reader-unavailable`.

The read and preview lane rejects SQL wrappers that interpret nested statements and functions that can suspend or lock other work. Both operations roll back the reader transaction after collecting the result.

The project-name column grant lets PostgreSQL plan a rename. A restrictive row policy denies changes to Steward readers even when another policy allows updates. The Gateway database owner retains access to the cluster identity function that records retirement evidence.

## Migration

1. Apply the Gateway migrations through `154_steward_read_privileges.sql`.
2. As the database operator, call `SELECT harness.provision_steward_reader('your-organization-slug');`. Set a password on the returned login using the database's credential provisioning procedure. Keep the login dedicated to this organization.
3. Store the login's connection URL in a private file that the Gateway account can read. Place it outside the Runtime workspaces and Steward read roots. Set `HGW_STEWARD_READ_DATABASE_URL_FILE` to the absolute path on each enabled Steward Gateway.
4. After restarting the Gateway, use `steward_query` to run `SELECT name FROM harness.projects` and confirm the result contains the organization's projects. `dry_run` plans require the reader to hold the corresponding PostgreSQL privileges.
