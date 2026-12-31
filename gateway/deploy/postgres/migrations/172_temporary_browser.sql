-- A temporary browser has a session-bound coordination record, never an account or a grant.
ALTER TABLE harness.browser_profiles
  ADD COLUMN temporary_holder_key text,
  DROP CONSTRAINT browser_profiles_scope_check,
  DROP CONSTRAINT browser_profiles_check,
  ADD CONSTRAINT browser_profiles_scope_check CHECK (
    (scope = 'user' AND temporary_holder_key IS NULL AND owner_user_id IS NOT NULL AND source_kind = 'managed')
    OR (scope = 'system' AND temporary_holder_key IS NULL AND owner_user_id IS NULL)
    OR (scope = 'temporary' AND temporary_holder_key IS NOT NULL AND length(temporary_holder_key) = 64
        AND owner_user_id IS NULL AND source_kind = 'managed' AND engine_kind = 'chromium_lite')
  );
CREATE UNIQUE INDEX browser_profiles_temporary_holder_idx
  ON harness.browser_profiles (organization_id, node_id, temporary_holder_key)
  WHERE temporary_holder_key IS NOT NULL;
