-- Persist the host kernel boot UUID alongside the active runtime generation so
-- a verified host reboot can safely retire that generation even if its
-- node-local supervisor owner file was lost.
ALTER TABLE harness.instances
  ADD COLUMN IF NOT EXISTS boot_id uuid;
