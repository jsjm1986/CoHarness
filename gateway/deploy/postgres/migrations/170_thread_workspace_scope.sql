-- The previous switch covered both other workspaces and other Runtimes.
-- Copy each layer once, including explicit denials. NULL still means inherit.
ALTER TABLE harness.user_preferences
  ADD COLUMN thread_messages_cross_workspace boolean NOT NULL DEFAULT false;
UPDATE harness.user_preferences SET thread_messages_cross_workspace=true
  WHERE thread_messages_cross_project;

ALTER TABLE harness.thread_message_runtime_preferences ADD COLUMN cross_workspace boolean;
UPDATE harness.thread_message_runtime_preferences SET cross_workspace=cross_project
  WHERE cross_project IS NOT NULL;

ALTER TABLE harness.thread_message_project_limits ADD COLUMN cross_workspace boolean CHECK (cross_workspace IS NOT TRUE);
UPDATE harness.thread_message_project_limits SET cross_workspace=false WHERE cross_project IS FALSE;
