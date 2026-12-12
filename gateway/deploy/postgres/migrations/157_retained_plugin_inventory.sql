-- The last reported plugin inventory and the saved plugin state have independent lifetimes.
CREATE OR REPLACE FUNCTION harness.retained_project_payload(org uuid,project uuid,allocation uuid) RETURNS SETOF text LANGUAGE plpgsql STABLE SET search_path=pg_catalog AS $$
DECLARE t text;present boolean;
BEGIN
  FOREACH t IN ARRAY ARRAY['project_decisions','project_decision_versions','conversation_sessions','conversation_events','conversation_search','conversation_append_batches',
    'conversation_draft_reservations','conversation_participants','conversation_interaction_responses','conversation_migrations','conversation_migrated_events',
    'execution_sessions','execution_inputs','execution_relays','execution_scopes','desktop_session_confirmations','plugin_states','plugin_inventory',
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
