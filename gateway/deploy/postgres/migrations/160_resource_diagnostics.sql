-- An earlier grant or queue deadline cannot date an unconfirmed close. Older observations remain unknown.
ALTER TABLE harness.node_resource_requests ADD COLUMN uncertain_since timestamptz;
ALTER TABLE harness.node_resource_state ADD COLUMN rejections jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Include the full reservation identity so unrelated sessions and process starts do not affect a model refusal.
CREATE INDEX node_resource_nested ON harness.node_resource_requests
  (organization_id,node_id,runtime_kind,runtime_public_id,generation,kind,session_id)
  INCLUDE (state) WHERE state<>'queued' AND session_id IS NOT NULL;

-- Only the transition starts this clock, including reports from older Gateway processes.
CREATE FUNCTION harness.mark_resource_uncertain() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  NEW.uncertain_since := clock_timestamp();
  RETURN NEW;
END
$$;
CREATE TRIGGER mark_resource_uncertain BEFORE UPDATE OF state ON harness.node_resource_requests
  FOR EACH ROW WHEN (OLD.state='active' AND NEW.state='uncertain')
  EXECUTE FUNCTION harness.mark_resource_uncertain();

-- Distinguish consumption of a healthy sample's credits from a sample that disallows all new starts.
-- The caller supplies the decision time so that a later clock tick cannot alter the refusal evidence.
CREATE FUNCTION harness.resource_credit_reason(s harness.node_resource_state, at_time timestamptz)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  IF s.valid_until IS NULL OR s.valid_until<=at_time THEN RETURN 'stale'; END IF;
  IF s.credits>0 THEN
    IF harness.node_execution_available(s.organization_id,s.node_id) THEN RETURN NULL; END IF;
    RETURN 'unavailable';
  END IF;
  IF s.sampled_at IS NOT NULL AND s.sampled_at+(s.limits->>'staleMs')::int*interval '1 millisecond'<=at_time THEN
    RETURN 'stale';
  END IF;
  IF s.pressure->>'memory'<>'normal' OR
    (s.pressure->>'memoryAvailableRatio')::double precision<=(s.limits->>'linuxMemoryReserveRatio')::double precision
    THEN RETURN 'memory'; END IF;
  IF (s.pressure->>'cpu')::double precision>=(s.limits->>'cpuTarget')::double precision THEN RETURN 'cpu'; END IF;
  IF (s.pressure->>'eventLoopMs')::double precision>=(s.limits->>'eventLoopTargetMs')::double precision THEN RETURN 'event-loop'; END IF;
  RETURN 'exhausted';
END
$$;

CREATE FUNCTION harness.request_node_resource(tenant uuid, computer uuid, owner_kind text, owner_id bigint,
  owner_generation bigint, environment uuid, process_owner uuid, initial_limits jsonb, request_sequence bigint,
  request_operation uuid, resource_kind text, actor bigint, project bigint, session_key text,
  request_fingerprint text, request_bytes integer, scope_key uuid, origin text, administrative boolean, diagnostics boolean)
RETURNS TABLE (limits jsonb, state text, refusal text, blocker text, pressure text)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
DECLARE
  current_runtime uuid;
  prior_fingerprint text;
  stored_operation uuid;
  last_registered bigint;
  queued_count bigint;
  kind_count bigint;
  actor_count bigint;
  project_count bigint;
  reserved_bytes bigint;
  actor_turn bigint;
  workspace_turn bigint;
  next_position bigint;
  fresh_credit boolean;
  decision_at timestamptz;
BEGIN
  PERFORM set_config('lock_timeout',CASE WHEN current_setting('statement_timeout')='0'
    THEN current_setting('lock_timeout') ELSE current_setting('statement_timeout') END,true);
  limits := harness.lock_node_resources(tenant,computer,initial_limits);
  current_runtime := harness.lock_current_node_resource_owner(tenant,computer,owner_kind,owner_id,owner_generation,
    environment,process_owner,false);

  SELECT r.fingerprint INTO prior_fingerprint FROM harness.node_resource_requests r
    WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation,r.sequence)
      =(tenant,computer,owner_kind,owner_id,owner_generation,request_sequence);
  IF FOUND THEN
    IF prior_fingerprint<>request_fingerprint THEN
      RAISE EXCEPTION USING ERRCODE='P4202',MESSAGE='resource request conflicts with its first registration';
    END IF;
  ELSE
    SELECT r.last_sequence INTO last_registered FROM harness.node_resource_runtimes r
      WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation)
        =(tenant,computer,owner_kind,owner_id,owner_generation);
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE='P4203',MESSAGE='resource Runtime is not registered';
    END IF;
    IF request_sequence<=last_registered THEN
      state := 'closed';
      RETURN NEXT;
      RETURN;
    END IF;
    IF request_sequence<>last_registered+1 THEN
      RAISE EXCEPTION USING ERRCODE='P4204',MESSAGE='resource registration sequence is not contiguous';
    END IF;
    IF EXISTS(SELECT 1 FROM harness.node_resource_requests r
      WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation,r.operation_id)
        =(tenant,computer,owner_kind,owner_id,owner_generation,request_operation)) THEN
      RAISE EXCEPTION USING ERRCODE='P4205',MESSAGE='resource operation is already registered at another sequence';
    END IF;

    UPDATE harness.node_resource_runtimes r SET last_sequence=request_sequence
      WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation)
        =(tenant,computer,owner_kind,owner_id,owner_generation);
    -- The node lock excludes concurrent inserts. An empty queue has no earlier turns to serve.
    -- The scheduler still checks registration, authority, deadlines and credits before any grant.
    IF EXISTS(SELECT FROM harness.node_resource_requests r
      WHERE r.organization_id=tenant AND r.node_id=computer AND r.state='queued') THEN
      PERFORM harness.schedule_node_resources(tenant,computer);
    END IF;

    decision_at := clock_timestamp();
    SELECT COALESCE(s.credits>0 AND s.valid_until>decision_at AND harness.node_execution_available(tenant,computer),false)
      INTO fresh_credit FROM harness.node_resource_state s WHERE s.organization_id=tenant AND s.node_id=computer;
    IF owner_kind<>'gateway' AND session_key IS NOT NULL AND NOT fresh_credit THEN
      WITH RECURSIVE chain AS (
        SELECT s.session_id,s.parent_session_id FROM harness.execution_sessions s
          WHERE (s.organization_id,s.runtime_kind,s.runtime_public_id,s.runtime_id,s.session_id)
            =(tenant,owner_kind,owner_id,current_runtime,session_key)
        UNION ALL
        SELECT s.session_id,s.parent_session_id FROM harness.execution_sessions s JOIN chain ON s.session_id=chain.parent_session_id
          WHERE (s.organization_id,s.runtime_kind,s.runtime_public_id,s.runtime_id)=(tenant,owner_kind,owner_id,current_runtime)
      ) SELECT CASE WHEN bool_or(r.state='active') AND bool_or(r.state='uncertain') THEN 'both'
          WHEN bool_or(r.state='uncertain') THEN 'uncertain' WHEN bool_or(r.state='active') THEN 'active' END
        INTO blocker FROM chain JOIN harness.node_resource_requests r USING (session_id)
        WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation,r.kind)
          =(tenant,computer,owner_kind,owner_id,owner_generation,resource_kind) AND r.state<>'queued' AND r.session_id IS NOT NULL;
      IF blocker IS NOT NULL THEN refusal := 'nested-capacity'; END IF;
    END IF;

    -- Nested refusals need neither queue counts nor a metadata scan across every owner.
    IF refusal IS NULL THEN
      SELECT count(*) FILTER (WHERE r.state='queued'),
        count(*) FILTER (WHERE r.state='queued' AND r.kind=resource_kind),
        count(*) FILTER (WHERE r.state='queued' AND r.actor_public_id=actor),
        count(*) FILTER (WHERE r.state='queued' AND r.project_public_id=project),
        COALESCE(sum(r.queued_bytes),0),
        min(r.user_turn) FILTER (WHERE r.state='queued' AND r.actor_public_id=actor),
        min(r.project_turn) FILTER (WHERE r.state='queued' AND r.actor_public_id=actor AND r.project_public_id=project)
        INTO queued_count,kind_count,actor_count,project_count,reserved_bytes,actor_turn,workspace_turn
        FROM harness.node_resource_requests r WHERE r.organization_id=tenant AND r.node_id=computer;
      IF NOT fresh_credit OR kind_count<>0 OR EXISTS(SELECT 1 FROM harness.instances i
        LEFT JOIN harness.users u ON u.id=i.user_id LEFT JOIN harness.projects p ON p.id=i.project_id
        WHERE i.organization_id=tenant AND i.assigned_node_id=computer AND i.observed_state IN ('ready','starting','stopping')
          AND NOT (i.observed_state='starting' AND i.allocation_state IN ('not-started','waiting'))
          AND NOT EXISTS(SELECT 1 FROM harness.node_resource_runtimes r WHERE r.organization_id=tenant AND r.node_id=computer
            AND r.runtime_kind=CASE WHEN i.user_id IS NULL THEN 'project' ELSE 'user' END
            AND r.runtime_public_id=COALESCE(u.public_id,p.public_id) AND r.generation=i.generation AND r.runtime_id=i.runtime_id)) THEN
        IF queued_count>=(limits->>'maxQueued')::bigint THEN refusal := 'queue-full';
        ELSIF actor_count>=(limits->>'maxQueuedPerUser')::bigint THEN refusal := 'user-queue-full';
        ELSIF project<>0 AND project_count>=(limits->>'maxQueuedPerProject')::bigint THEN refusal := 'project-queue-full';
        END IF;
      END IF;
      IF refusal IS NULL AND reserved_bytes+request_bytes>(limits->>'maxQueuedBytes')::bigint THEN refusal := 'queue-bytes'; END IF;
    END IF;
    IF refusal IS NOT NULL THEN
      UPDATE harness.node_resource_state s SET rejected=s.rejected+1,
        rejections=jsonb_set(s.rejections,ARRAY[refusal],to_jsonb(COALESCE((s.rejections->>refusal)::bigint,0)+1))
        WHERE s.organization_id=tenant AND s.node_id=computer
        RETURNING CASE WHEN diagnostics AND NOT fresh_credit THEN harness.resource_credit_reason(s,decision_at) END INTO pressure;
      state := 'refused';
      RETURN NEXT;
      RETURN;
    END IF;

    UPDATE harness.node_resource_state s SET next_turn=s.next_turn+1 WHERE s.organization_id=tenant AND s.node_id=computer
      RETURNING s.next_turn INTO next_position;
    INSERT INTO harness.node_resource_requests
      (organization_id,node_id,runtime_kind,runtime_public_id,generation,sequence,operation_id,kind,actor_public_id,project_public_id,
       session_id,fingerprint,state,user_turn,project_turn,queued_bytes,deadline,scope_id,origin_kind,principal_admin)
      VALUES(tenant,computer,owner_kind,owner_id,owner_generation,request_sequence,request_operation,resource_kind,actor,project,
        session_key,request_fingerprint,'queued',COALESCE(actor_turn,next_position),COALESCE(workspace_turn,next_position),
        request_bytes,clock_timestamp()+(limits->>'maxWaitMs')::integer*interval '1 millisecond',scope_key,origin,administrative);
  END IF;

  PERFORM harness.schedule_node_resources(tenant,computer);
  SELECT r.state,r.operation_id INTO state,stored_operation FROM harness.node_resource_requests r
    WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation,r.sequence)
      =(tenant,computer,owner_kind,owner_id,owner_generation,request_sequence);
  IF FOUND AND stored_operation IS DISTINCT FROM request_operation THEN
    RAISE EXCEPTION USING ERRCODE='P4206',MESSAGE='resource operation does not own this sequence';
  END IF;
  state := COALESCE(state,'closed');
  IF state='queued' AND diagnostics THEN
    SELECT harness.resource_credit_reason(s,clock_timestamp()) INTO pressure
      FROM harness.node_resource_state s WHERE s.organization_id=tenant AND s.node_id=computer;
  END IF;
  RETURN NEXT;
END
$$;

-- Keep the three original output columns for Gateways that predate admission diagnostics.
CREATE OR REPLACE FUNCTION harness.request_node_resource(tenant uuid, computer uuid, owner_kind text, owner_id bigint,
  owner_generation bigint, environment uuid, process_owner uuid, initial_limits jsonb, request_sequence bigint,
  request_operation uuid, resource_kind text, actor bigint, project bigint, session_key text,
  request_fingerprint text, request_bytes integer, scope_key uuid, origin text, administrative boolean)
RETURNS TABLE (limits jsonb, state text, refusal text)
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
  SELECT r.limits,r.state,r.refusal FROM harness.request_node_resource(
    tenant,computer,owner_kind,owner_id,owner_generation,environment,process_owner,initial_limits,
    request_sequence,request_operation,resource_kind,actor,project,session_key,request_fingerprint,
    request_bytes,scope_key,origin,administrative,false) r
$$;

CREATE OR REPLACE FUNCTION harness.read_node_resource_admissions(tenant uuid, computer uuid, owner_kind text, owner_id bigint,
  owner_generation bigint, environment uuid, process_owner uuid, initial_limits jsonb, sequences bigint[])
RETURNS TABLE (limits jsonb, admissions jsonb)
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path=pg_catalog AS $$
BEGIN
  PERFORM set_config('lock_timeout',CASE WHEN current_setting('statement_timeout')='0'
    THEN current_setting('lock_timeout') ELSE current_setting('statement_timeout') END,true);
  limits := harness.lock_node_resources(tenant,computer,initial_limits);
  PERFORM harness.lock_current_node_resource_owner(tenant,computer,owner_kind,owner_id,owner_generation,
    environment,process_owner,false);
  PERFORM harness.schedule_node_resources(tenant,computer);
  SELECT COALESCE(jsonb_agg(a),'[]'::jsonb) INTO admissions FROM (
    SELECT r.sequence::text,r.operation_id::text,r.state,r.origin_kind,r.session_id,r.scope_id::text,
      r.actor_public_id::text,r.principal_admin,
      CASE WHEN r.state='queued' THEN (SELECT harness.resource_credit_reason(s,clock_timestamp())
        FROM harness.node_resource_state s WHERE s.organization_id=tenant AND s.node_id=computer) END AS pressure
      FROM harness.node_resource_requests r
      WHERE (r.organization_id,r.node_id,r.runtime_kind,r.runtime_public_id,r.generation)
        =(tenant,computer,owner_kind,owner_id,owner_generation) AND r.sequence=ANY(sequences)
  ) a;
  RETURN NEXT;
END
$$;
