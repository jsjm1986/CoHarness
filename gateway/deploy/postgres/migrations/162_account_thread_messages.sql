ALTER TABLE harness.user_preferences
  ADD COLUMN thread_messages_enabled boolean NOT NULL DEFAULT true,
  ADD COLUMN thread_messages_cross_project boolean NOT NULL DEFAULT false,
  ADD COLUMN thread_messages_collaborators boolean NOT NULL DEFAULT false;
