-- Existing accounts retain the Web defaults. NULL in an override means inherit that field.
ALTER TABLE harness.user_preferences
  ADD COLUMN thread_messages_max_rounds smallint NOT NULL DEFAULT 3 CHECK (thread_messages_max_rounds BETWEEN 1 AND 64),
  ADD COLUMN thread_messages_allow_extension boolean NOT NULL DEFAULT true;

CREATE TABLE harness.thread_message_runtime_preferences (
  organization_id uuid NOT NULL,
  user_id uuid NOT NULL,
  runtime_id uuid NOT NULL,
  enabled boolean,
  cross_project boolean,
  collaborators boolean,
  max_rounds smallint CHECK (max_rounds BETWEEN 1 AND 64),
  allow_extension boolean,
  PRIMARY KEY (organization_id, user_id, runtime_id),
  FOREIGN KEY (user_id, organization_id) REFERENCES harness.users(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (runtime_id, organization_id) REFERENCES harness.runtime_environments(id, organization_id) ON DELETE CASCADE
);

-- A project can prohibit a feature or cap a number. It cannot grant an opt-in.
CREATE TABLE harness.thread_message_project_limits (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  enabled boolean CHECK (enabled IS NOT TRUE),
  cross_project boolean CHECK (cross_project IS NOT TRUE),
  collaborators boolean CHECK (collaborators IS NOT TRUE),
  max_rounds smallint CHECK (max_rounds BETWEEN 1 AND 64),
  allow_extension boolean CHECK (allow_extension IS NOT TRUE),
  PRIMARY KEY (organization_id, project_id),
  FOREIGN KEY (project_id, organization_id) REFERENCES harness.projects(id, organization_id) ON DELETE CASCADE
);

-- Record the attempt before asking. An interrupted or declined question cannot reopen on replay.
CREATE TABLE harness.thread_message_reviews (
  organization_id uuid NOT NULL,
  runtime_id uuid NOT NULL,
  receipt_hash text NOT NULL CHECK (length(receipt_hash)=64),
  proposal_hash text NOT NULL CHECK (length(proposal_hash)=64),
  generation bigint NOT NULL,
  PRIMARY KEY (organization_id, runtime_id, receipt_hash),
  FOREIGN KEY (runtime_id, organization_id) REFERENCES harness.runtime_environments(id, organization_id) ON DELETE CASCADE
);
