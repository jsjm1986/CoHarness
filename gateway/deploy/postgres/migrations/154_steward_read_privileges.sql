REVOKE EXECUTE ON FUNCTION harness.retirement_source_cluster() FROM PUBLIC;

-- PostgreSQL checks the column grant when planning a rename with ANALYZE OFF.
-- The restrictive policy keeps every Steward reader out of actual writes.
CREATE POLICY steward_projects_no_reader_updates ON harness.projects AS RESTRICTIVE FOR UPDATE
  USING (NOT starts_with(session_user::text, 'hgw_steward_read_'))
  WITH CHECK (NOT starts_with(session_user::text, 'hgw_steward_read_'));
