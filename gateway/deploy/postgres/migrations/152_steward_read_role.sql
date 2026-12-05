-- Steward SQL reads run as an organization-specific authenticated database role.
DO $$
DECLARE
  relation text;
  tenant_column text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['organizations','projects','compute_nodes','runtime_environments','instances','model_catalog','audit_events'] LOOP
    tenant_column := CASE WHEN relation='organizations' THEN 'id' ELSE 'organization_id' END;
    EXECUTE format('ALTER TABLE harness.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY steward_other_logins ON harness.%I USING (NOT starts_with(session_user::text, ''hgw_steward_read_''))', relation);
    EXECUTE format('CREATE POLICY steward_organization_read ON harness.%I FOR SELECT USING (session_user::text = ''hgw_steward_read_'' || %I::text)', relation, tenant_column);
  END LOOP;
END $$;

CREATE FUNCTION harness.provision_steward_reader(organization_slug text) RETURNS name
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE
  reader name;
BEGIN
  SELECT 'hgw_steward_read_' || id::text INTO STRICT reader
  FROM harness.organizations WHERE slug::text=organization_slug;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=reader) THEN
    EXECUTE format('CREATE ROLE %I LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION', reader);
  END IF;
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), reader);
  EXECUTE format('GRANT USAGE ON SCHEMA harness TO %I', reader);
  EXECUTE format('GRANT SELECT ON harness.organizations, harness.projects, harness.compute_nodes, harness.runtime_environments, harness.model_catalog TO %I', reader);
  EXECUTE format('GRANT SELECT (id,organization_id,runtime_id,user_id,project_id,assigned_node_id,desired_state,observed_state,generation,observed_generation,last_heartbeat_at,started_at,last_activity_at) ON harness.instances TO %I', reader);
  EXECUTE format('GRANT SELECT (id,organization_id,occurred_at,actor_user_id,action,resource_type,resource_id,outcome,status_code) ON harness.audit_events TO %I', reader);
  EXECUTE format('GRANT UPDATE (name) ON harness.projects TO %I', reader);
  RETURN reader;
END $$;

REVOKE ALL ON FUNCTION harness.provision_steward_reader(text) FROM PUBLIC;
