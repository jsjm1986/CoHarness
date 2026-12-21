ALTER TABLE harness.user_preferences
  ADD COLUMN coding_view_enabled boolean,
  ADD COLUMN coding_view_migrated_at timestamptz;
