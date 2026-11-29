CREATE TABLE harness.project_decisions (
  organization_id uuid NOT NULL, runtime_id uuid NOT NULL, project_id uuid NOT NULL,
  runtime_namespace text GENERATED ALWAYS AS (runtime_id::text) STORED,
  decision_id text NOT NULL CHECK (decision_id <> ''), session_id text NOT NULL, root_session_id text NOT NULL,
  call_id text NOT NULL, questions json NOT NULL, scope_id text,
  opened_seq bigint NOT NULL CHECK (opened_seq >= 0),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'received', 'adopted')),
  adopted_event_seq bigint, adopted_batch_id uuid,
  opening_turn integer, opening_step integer, continuation_turn integer, continuation_seq bigint,
  historical boolean NOT NULL DEFAULT false,
  continuation text NOT NULL DEFAULT 'pending' CHECK (continuation IN ('pending','completed','needs-review')),
  PRIMARY KEY (organization_id,runtime_id,decision_id),
  UNIQUE (organization_id,runtime_id,session_id,call_id),
  FOREIGN KEY (organization_id,runtime_namespace,session_id)
    REFERENCES harness.conversation_sessions(organization_id,runtime_namespace,id) ON DELETE CASCADE,
  CHECK (version>1 OR state='open'),
  CHECK ((state='adopted') = (adopted_event_seq IS NOT NULL)),
  CHECK ((state='adopted') = (adopted_batch_id IS NOT NULL))
);
CREATE INDEX project_decision_roots ON harness.project_decisions(organization_id,runtime_id,root_session_id,session_id);
CREATE INDEX project_decision_pending ON harness.project_decisions
  (organization_id,runtime_id,project_id,session_id COLLATE "C",opened_seq,decision_id COLLATE "C")
  WHERE NOT historical AND continuation='pending' AND state IN ('received','adopted');

-- A command receipt survives withdrawal, replacement and adoption of its answer.
CREATE TABLE harness.project_decision_versions (
  organization_id uuid NOT NULL, runtime_id uuid NOT NULL, decision_id text NOT NULL,
  version integer NOT NULL CHECK (version > 1), submission_id text NOT NULL,
  actor_id uuid NOT NULL, actor_public_id bigint NOT NULL CHECK (actor_public_id > 0),
  action text NOT NULL CHECK (action IN ('answer','withdraw','invalidate')),
  answers json, reason text, input_id uuid, participant json, recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,runtime_id,decision_id,version),
  UNIQUE (organization_id,runtime_id,submission_id),
  FOREIGN KEY (organization_id,runtime_id,decision_id)
    REFERENCES harness.project_decisions(organization_id,runtime_id,decision_id) ON DELETE CASCADE,
  CHECK ((action='answer') = (answers IS NOT NULL)),
  CHECK ((action='answer') = (input_id IS NOT NULL)),
  CHECK ((action='answer') = (participant IS NOT NULL)),
  CHECK ((action='invalidate') = (reason IS NOT NULL))
);

DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['project_decisions','project_decision_versions'] LOOP
    EXECUTE format('CREATE TRIGGER require_shared_insert AFTER INSERT ON harness.%I REFERENCING NEW TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION harness.refuse_remote_session_payload()', relation);
    EXECUTE format('CREATE TRIGGER require_shared_update AFTER UPDATE ON harness.%I REFERENCING NEW TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION harness.refuse_remote_session_payload()', relation);
    EXECUTE format('CREATE TRIGGER track_source_delete AFTER DELETE ON harness.%I REFERENCING OLD TABLE AS incoming FOR EACH STATEMENT EXECUTE FUNCTION harness.refuse_remote_session_payload()', relation);
  END LOOP;
END $$;

-- An unplanned copy made by an older release cannot attest the newly owned tables.
UPDATE harness.project_content_copy_jobs SET source_revision=source_revision+1 WHERE NOT published;

CREATE OR REPLACE FUNCTION harness.retained_project_payload(org uuid,project uuid,allocation uuid) RETURNS SETOF text LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE t text;present boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_decisions','project_decision_versions','conversation_sessions','conversation_events','conversation_search','conversation_append_batches',
    'conversation_draft_reservations','conversation_participants','conversation_interaction_responses','conversation_migrations','conversation_migrated_events',
    'execution_sessions','execution_inputs','execution_relays','execution_scopes','desktop_session_confirmations','plugin_states',
    'conversation_archive_records','conversation_archive_search','content_files','runtime_workspace_catalog'] LOOP
    EXECUTE format('SELECT EXISTS(SELECT FROM harness.%I WHERE organization_id=$1 AND runtime_id=$2)',t) INTO present USING org,allocation;
    IF present THEN RETURN NEXT t; END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['project_journal','project_journal_state','project_journal_materials','project_journal_requests'] LOOP
    EXECUTE format('SELECT EXISTS(SELECT FROM harness.%I WHERE organization_id=$1 AND project_id=$2)',t) INTO present USING org,project;
    IF present THEN RETURN NEXT t; END IF;
  END LOOP;
  IF EXISTS(SELECT FROM harness.content_files WHERE organization_id=org AND project_id=project) THEN RETURN NEXT 'project_file_references'; END IF;
  IF EXISTS(SELECT FROM harness.conversation_archive_records a JOIN harness.projects p ON p.organization_id=org AND p.id=project
    WHERE a.organization_id=org AND a.runtime_kind='project' AND (a.project_id=project OR a.runtime_public_id=p.public_id)) THEN RETURN NEXT 'historical_archive'; END IF;
  IF EXISTS(SELECT FROM harness.document_catalog WHERE organization_id=org AND scope_project_id=project) THEN RETURN NEXT 'document_catalog'; END IF;
  IF EXISTS(SELECT FROM harness.document_operations WHERE organization_id=org AND (source_project_id=project OR target_project_id=project)) THEN RETURN NEXT 'document_operations'; END IF;
  IF EXISTS(SELECT FROM harness.document_projection_checkpoints WHERE organization_id=org AND scope_project_id=project) THEN RETURN NEXT 'document_checkpoints'; END IF;
  IF EXISTS(SELECT FROM harness.projects WHERE id=project AND organization_id=org AND name::text<>'hgw-project-'||project::text)
    OR EXISTS(SELECT FROM harness.project_mounts WHERE project_id=project AND organization_id=org AND (local_path<>'urn:hgw:project:'||project::text OR canonical_path<>'urn:hgw:project:'||project::text)) THEN RETURN NEXT 'project_display'; END IF;
END $$;
