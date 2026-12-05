---
kind: upgrade-guide
description: Ordinary Gateway password changes require the current password.
---

# Gateway browser password confirmation

English | [中文](guide.zh.md)

## Change

The ordinary `POST /account/password` form requires `currentPassword` and the replacement `password`. Current-password verification shares sign-in limits. A required first change still uses the user's active session and the replacement password.

The Gateway returns 503 with `Retry-After` when the sign-in queue is full. Account or source lockouts continue to return 429. A successful password change keeps the submitting session and revokes the account's other sessions.

## Migration

1. Update callers that submit the ordinary password form to provide `currentPassword` from the signed-in user. Let browsers fill the current and replacement password fields through their respective autofill hints.
2. Retry sign-in after `Retry-After` when Gateway capacity is temporarily exhausted. Review `HGW_LOGIN_MAX_ACTIVE` and `HGW_LOGIN_MAX_QUEUED` for the deployment's capacity.
3. Verify a required first change, a normal password change with current password confirmation, and revocation of another signed-in session.
