---
kind: upgrade-guide
description: Steward stop controls refuse maintenance Runtimes, restarts require an incompatible reviewed generation, and node drains report retained generations.
---
# Steward terminal authorization and Runtime retention

English | [中文](guide.zh.md)

## Change

Steward user terminals use current administrator membership, the node's Steward qualification and user terminal qualification instead of ordinary project membership and project terminal policy. Ordinary project rules remain unchanged.

Administrator stop and data-changing controls refuse Steward Runtimes with `steward-reserved`. An administrator can restart an exact ready generation whose launch stamp is incompatible with the Gateway build. Shutdown drain reports a Steward generation as `state: retained` without process-stop or checkpoint evidence.

## Migration

1. Keep the administrator's Steward and user terminal qualifications enabled on the maintenance computer. Do not create ordinary project members to work around terminal authorization.
2. Update consumers of Runtime drain reports to recognize `retained`. Do not wait for a Steward stop or treat retention as permission to delete its live release directory.
3. Retry a retained terminal's close request after deploying the Gateway change. Verify that a node drain retains the generation. To upgrade an incompatible survivor, wait for its work to reach a safe stopping point, read its current generation, and submit `POST /admin/api/runtimes/<runtimeId>/restart` with `{ "generation": <reviewedGeneration> }`. Verify that the replacement is ready and starts a new generation.
4. Keep an out-of-band recovery path. Managed browser access, model proxying and authorization still require Gateway and PostgreSQL; retaining the Runtime does not provide an independent rescue entrypoint. Provision the optional [independent service](../../../user/guide/steward-rescue.md) separately. `HGW_STEWARD_RESCUE_URLS` can advertise its credential-free HTTPS root per compute-node UUID without moving existing history or stopping the managed Runtime.
