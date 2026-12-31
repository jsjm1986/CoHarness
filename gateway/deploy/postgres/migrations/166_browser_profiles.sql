-- Managed browser profiles, explicit persistent fingerprints, Runtime-scoped grants, exclusive leases/queue, and audit log.

CREATE TABLE harness.browser_profiles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  node_id uuid NOT NULL,
  scope text NOT NULL CHECK (scope IN ('system', 'user')),
  owner_user_id uuid REFERENCES harness.users(id) ON DELETE CASCADE,
  source_kind text NOT NULL CHECK (source_kind IN ('managed', 'mounted_host_profile')),
  engine_kind text NOT NULL DEFAULT 'chromium_lite' CHECK (engine_kind IN ('chromium_lite', 'chromium_headed_vnc', 'camoucat_vnc', 'fingerprint_chromium_vnc')),
  display_name text NOT NULL CHECK (length(trim(display_name)) BETWEEN 1 AND 80),
  site_tags text[] NOT NULL DEFAULT '{}',
  notes text CHECK (notes IS NULL OR length(notes) <= 500),
  storage_subpath text CHECK (storage_subpath IS NULL OR length(storage_subpath) BETWEEN 1 AND 256),
  host_user_data_dir text CHECK (host_user_data_dir IS NULL OR length(host_user_data_dir) BETWEEN 1 AND 1024),
  host_profile_directory text CHECK (host_profile_directory IS NULL OR length(host_profile_directory) BETWEEN 1 AND 128),
  fingerprint_config jsonb NOT NULL,
  disable_devtools boolean NOT NULL DEFAULT true,
  url_policy_mode text NOT NULL DEFAULT 'denylist' CHECK (url_policy_mode IN ('denylist', 'allowlist')),
  allowed_domains text[] NOT NULL DEFAULT '{}',
  denied_url_patterns text[] NOT NULL DEFAULT '{}',
  idle_release_seconds integer NOT NULL DEFAULT 1800 CHECK (idle_release_seconds BETWEEN 60 AND 86400),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled', 'resetting')),
  fencing_seq bigint NOT NULL DEFAULT 0 CHECK (fencing_seq >= 0),
  queue_seq bigint NOT NULL DEFAULT 0 CHECK (queue_seq >= 0),
  last_verified_login_at timestamptz,
  last_exit_ip text CHECK (last_exit_ip IS NULL OR length(last_exit_ip) <= 64),
  last_exit_country text CHECK (last_exit_country IS NULL OR length(last_exit_country) <= 16),
  last_exit_asn text CHECK (last_exit_asn IS NULL OR length(last_exit_asn) <= 64),
  last_exit_org text CHECK (last_exit_org IS NULL OR length(last_exit_org) <= 256),
  last_exit_risk text CHECK (last_exit_risk IS NULL OR last_exit_risk IN ('low_isp_or_residential', 'high_datacenter', 'unknown')),
  last_proxy_checked_at timestamptz,
  created_by_user_id uuid REFERENCES harness.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz,
  FOREIGN KEY (node_id, organization_id) REFERENCES harness.compute_nodes(id, organization_id) ON DELETE CASCADE,
  CHECK (
    (scope = 'user' AND owner_user_id IS NOT NULL AND source_kind = 'managed')
    OR (scope = 'system' AND owner_user_id IS NULL)
  ),
  CHECK (
    (source_kind = 'managed' AND storage_subpath IS NOT NULL AND host_user_data_dir IS NULL)
    OR (source_kind = 'mounted_host_profile' AND host_user_data_dir IS NOT NULL AND storage_subpath IS NULL)
  )
);

CREATE INDEX browser_profiles_org_node_idx
  ON harness.browser_profiles (organization_id, node_id, scope)
  WHERE deleted_at IS NULL;

CREATE INDEX browser_profiles_owner_idx
  ON harness.browser_profiles (organization_id, owner_user_id, node_id)
  WHERE deleted_at IS NULL AND owner_user_id IS NOT NULL;

CREATE TABLE harness.browser_profile_grants (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES harness.browser_profiles(id) ON DELETE CASCADE,
  target_kind text NOT NULL CHECK (target_kind IN ('user_runtime', 'project_runtime')),
  target_user_id uuid REFERENCES harness.users(id) ON DELETE CASCADE,
  target_project_id uuid REFERENCES harness.projects(id) ON DELETE CASCADE,
  allow_agent_use boolean NOT NULL DEFAULT true,
  allow_project_ro_members boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  granted_by_user_id uuid REFERENCES harness.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_user_id uuid REFERENCES harness.users(id) ON DELETE SET NULL,
  CHECK (
    (target_kind = 'user_runtime' AND target_user_id IS NOT NULL AND target_project_id IS NULL)
    OR (target_kind = 'project_runtime' AND target_project_id IS NOT NULL AND target_user_id IS NULL)
  ),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);

CREATE UNIQUE INDEX browser_profile_grants_active_user_idx
  ON harness.browser_profile_grants (organization_id, profile_id, target_user_id)
  WHERE revoked_at IS NULL AND target_user_id IS NOT NULL;

CREATE UNIQUE INDEX browser_profile_grants_active_project_idx
  ON harness.browser_profile_grants (organization_id, profile_id, target_project_id)
  WHERE revoked_at IS NULL AND target_project_id IS NOT NULL;

CREATE INDEX browser_profile_grants_profile_idx
  ON harness.browser_profile_grants (organization_id, profile_id)
  WHERE revoked_at IS NULL;

CREATE TABLE harness.browser_profile_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES harness.browser_profiles(id) ON DELETE CASCADE,
  fencing bigint NOT NULL CHECK (fencing > 0),
  holder_key text NOT NULL CHECK (length(holder_key) BETWEEN 1 AND 128),
  holder_kind text NOT NULL CHECK (holder_kind IN ('session', 'admin_maintenance')),
  runtime_id uuid REFERENCES harness.runtime_environments(id) ON DELETE SET NULL,
  root_session_id text CHECK (root_session_id IS NULL OR length(root_session_id) BETWEEN 1 AND 512),
  actor_user_id uuid NOT NULL REFERENCES harness.users(id) ON DELETE CASCADE,
  control_owner text NOT NULL DEFAULT 'human' CHECK (control_owner IN ('human', 'agent')),
  handoff_reason text CHECK (handoff_reason IS NULL OR length(handoff_reason) <= 500),
  state text NOT NULL DEFAULT 'held' CHECK (state IN ('held', 'stopping', 'released')),
  acquired_at timestamptz NOT NULL DEFAULT now(),
  heartbeat_at timestamptz NOT NULL DEFAULT now(),
  last_activity_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  release_reason text CHECK (release_reason IS NULL OR length(release_reason) <= 128)
);

CREATE UNIQUE INDEX browser_profile_leases_single_active_idx
  ON harness.browser_profile_leases (profile_id)
  WHERE state IN ('held', 'stopping');

CREATE INDEX browser_profile_leases_profile_history_idx
  ON harness.browser_profile_leases (organization_id, profile_id, fencing DESC);

CREATE TABLE harness.browser_profile_queue (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES harness.browser_profiles(id) ON DELETE CASCADE,
  position bigint NOT NULL CHECK (position > 0),
  holder_key text NOT NULL CHECK (length(holder_key) BETWEEN 1 AND 128),
  runtime_id uuid REFERENCES harness.runtime_environments(id) ON DELETE SET NULL,
  root_session_id text CHECK (root_session_id IS NULL OR length(root_session_id) BETWEEN 1 AND 512),
  actor_user_id uuid NOT NULL REFERENCES harness.users(id) ON DELETE CASCADE,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'promoted', 'cancelled', 'expired')),
  queued_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz,
  lease_id uuid REFERENCES harness.browser_profile_leases(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX browser_profile_queue_active_holder_idx
  ON harness.browser_profile_queue (profile_id, holder_key)
  WHERE state = 'queued';

CREATE INDEX browser_profile_queue_order_idx
  ON harness.browser_profile_queue (profile_id, position ASC)
  WHERE state = 'queued';

CREATE TABLE harness.browser_profile_audit_events (
  id bigserial PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  profile_id uuid NOT NULL REFERENCES harness.browser_profiles(id) ON DELETE CASCADE,
  node_id uuid NOT NULL,
  actor_user_id uuid REFERENCES harness.users(id) ON DELETE SET NULL,
  runtime_id uuid REFERENCES harness.runtime_environments(id) ON DELETE SET NULL,
  session_id text CHECK (session_id IS NULL OR length(session_id) <= 512),
  lease_id uuid REFERENCES harness.browser_profile_leases(id) ON DELETE SET NULL,
  actor_mode text NOT NULL CHECK (actor_mode IN ('human', 'agent', 'admin_maintenance', 'system')),
  event_type text NOT NULL CHECK (event_type IN (
    'profile.created', 'profile.updated', 'profile.mounted', 'profile.detached',
    'profile.reset', 'profile.deleted', 'proxy.checked', 'grant.created', 'grant.revoked',
    'lease.acquired', 'lease.queued', 'lease.handoff', 'lease.released',
    'navigation.allowed', 'navigation.blocked', 'devtools.blocked', 'cdp.blocked'
  )),
  target_domain text CHECK (target_domain IS NULL OR length(target_domain) <= 255),
  target_path text CHECK (target_path IS NULL OR length(target_path) <= 1024),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (node_id, organization_id) REFERENCES harness.compute_nodes(id, organization_id) ON DELETE CASCADE
);

CREATE INDEX browser_profile_audit_profile_idx
  ON harness.browser_profile_audit_events (organization_id, profile_id, created_at DESC);

CREATE OR REPLACE FUNCTION harness.capture_access_invalidation()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior jsonb := to_jsonb(OLD);
  current_row jsonb := to_jsonb(NEW);
  organization uuid := (prior->>'organization_id')::uuid;
  user_id uuid;
  affected_project uuid;
  public_id bigint;
  subject jsonb;
BEGIN
  IF TG_OP='UPDATE' AND NOT EXISTS (
    SELECT 1 FROM unnest(string_to_array(TG_ARGV[0],',')) field
      WHERE prior->field IS DISTINCT FROM current_row->field
  ) THEN RETURN NEW; END IF;
  IF TG_TABLE_NAME='auth_sessions' THEN
    IF OLD.revoked_at IS NOT NULL OR OLD.expires_at<=now() OR OLD.absolute_expires_at<=now()
      OR (TG_OP='UPDATE' AND NEW.revoked_at IS NULL
        AND NEW.expires_at>=OLD.expires_at AND NEW.absolute_expires_at>=OLD.absolute_expires_at)
      THEN RETURN COALESCE(NEW,OLD); END IF;
  ELSIF TG_TABLE_NAME='conversation_sessions' AND TG_OP='UPDATE' THEN
    IF NOT EXISTS (SELECT 1 FROM unnest(ARRAY['visibility','project_id','creator_user_id','root_session_id']) field
      WHERE prior->field IS DISTINCT FROM current_row->field)
      AND (OLD.status='deleted') = (NEW.status='deleted') THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME='session_shares' THEN
    IF OLD.revoked_at IS NOT NULL OR OLD.expires_at<=now()
      OR (TG_OP='UPDATE' AND NEW.revoked_at IS NULL
        AND NEW.expires_at>=OLD.expires_at AND NEW.mode=OLD.mode)
      THEN RETURN COALESCE(NEW,OLD); END IF;
  ELSIF TG_TABLE_NAME='session_share_guests' THEN
    IF OLD.revoked_at IS NOT NULL OR OLD.expires_at<=now()
      OR (TG_OP='UPDATE' AND NEW.revoked_at IS NULL AND NEW.expires_at>=OLD.expires_at)
      THEN RETURN COALESCE(NEW,OLD); END IF;
  ELSIF TG_TABLE_NAME='browser_profile_grants' THEN
    IF OLD.revoked_at IS NOT NULL OR (OLD.expires_at IS NOT NULL AND OLD.expires_at<=now())
      THEN RETURN COALESCE(NEW,OLD); END IF;
  END IF;
  CASE TG_TABLE_NAME
    WHEN 'organizations' THEN
      PERFORM harness.invalidate_access(OLD.id,'{}'::jsonb);
      RETURN COALESCE(NEW,OLD);
    WHEN 'session_share_policies' THEN
      PERFORM harness.invalidate_access(OLD.organization_id,'{"sharePolicy":true}'::jsonb);
      RETURN COALESCE(NEW,OLD);
    WHEN 'session_shares' THEN
      PERFORM harness.invalidate_access(OLD.organization_id,jsonb_build_object('shareId',OLD.id::text));
      RETURN COALESCE(NEW,OLD);
    WHEN 'session_share_guests' THEN
      PERFORM harness.invalidate_access(OLD.organization_id,jsonb_build_object('shareId',OLD.share_id::text));
      RETURN COALESCE(NEW,OLD);
    WHEN 'browser_profiles' THEN
      PERFORM harness.invalidate_access(OLD.organization_id,jsonb_build_object('browserProfileId',OLD.id::text));
      RETURN COALESCE(NEW,OLD);
    WHEN 'browser_profile_grants' THEN
      PERFORM harness.invalidate_access(OLD.organization_id,jsonb_build_object('browserProfileId',OLD.profile_id::text));
      RETURN COALESCE(NEW,OLD);
    WHEN 'users' THEN
      subject := jsonb_build_object('userId',OLD.public_id,'restartRuntime',true);
    WHEN 'password_credentials' THEN user_id := OLD.user_id;
    WHEN 'memberships' THEN user_id := OLD.user_id;
    WHEN 'auth_sessions' THEN user_id := OLD.user_id;
    WHEN 'project_members' THEN user_id := OLD.user_id;
    WHEN 'projects' THEN affected_project := OLD.id;
    WHEN 'project_mounts' THEN affected_project := OLD.project_id;
    WHEN 'conversation_sessions' THEN
      affected_project := OLD.project_id;
      IF affected_project IS NULL THEN user_id := OLD.creator_user_id; END IF;
    WHEN 'conversation_archive_records' THEN
      subject := jsonb_build_object(
        CASE WHEN OLD.runtime_kind='user' THEN 'userId' ELSE 'projectId' END,OLD.runtime_public_id);
    WHEN 'document_catalog' THEN
      affected_project := OLD.scope_project_id;
      user_id := OLD.scope_user_id;
    ELSE RAISE EXCEPTION 'unsupported access invalidation table: %',TG_TABLE_NAME;
  END CASE;
  IF user_id IS NOT NULL THEN
    SELECT u.public_id,u.organization_id INTO public_id,organization FROM harness.users u WHERE u.id=user_id;
    IF public_id IS NOT NULL THEN
      subject := jsonb_build_object('userId',public_id);
      IF TG_TABLE_NAME IN ('password_credentials','memberships','project_members') THEN
        subject := subject || '{"restartRuntime":true}'::jsonb;
      ELSIF TG_TABLE_NAME='document_catalog' THEN
        subject := subject || '{"documentCatalog":true}'::jsonb;
      END IF;
    END IF;
  ELSIF affected_project IS NOT NULL THEN
    SELECT p.public_id INTO public_id FROM harness.projects p WHERE p.id=affected_project;
    IF public_id IS NOT NULL THEN
      subject := jsonb_build_object('projectId',public_id);
      IF TG_TABLE_NAME IN ('projects','project_mounts') THEN
        subject := subject || '{"restartRuntime":true}'::jsonb;
        FOR public_id IN SELECT u.public_id FROM harness.project_members m
          JOIN harness.users u ON u.id=m.user_id WHERE m.project_id=affected_project
        LOOP
          PERFORM harness.invalidate_access(organization,jsonb_build_object('userId',public_id,'restartRuntime',true));
        END LOOP;
      ELSIF TG_TABLE_NAME='document_catalog' THEN
        subject := subject || '{"documentCatalog":true}'::jsonb;
      END IF;
    END IF;
  END IF;
  IF subject IS NOT NULL THEN PERFORM harness.invalidate_access(organization,subject); END IF;
  RETURN COALESCE(NEW,OLD);
END;
$$;

CREATE TRIGGER browser_profiles_access
  BEFORE UPDATE OF status,deleted_at,engine_kind,disable_devtools,url_policy_mode,allowed_domains,denied_url_patterns,fingerprint_config OR DELETE
  ON harness.browser_profiles
  FOR EACH ROW EXECUTE FUNCTION harness.capture_access_invalidation('status,deleted_at,engine_kind,disable_devtools,url_policy_mode,allowed_domains,denied_url_patterns,fingerprint_config');

CREATE TRIGGER browser_profile_grants_access
  BEFORE UPDATE OF revoked_at,expires_at,allow_agent_use,allow_project_ro_members OR DELETE
  ON harness.browser_profile_grants
  FOR EACH ROW EXECUTE FUNCTION harness.capture_access_invalidation('revoked_at,expires_at,allow_agent_use,allow_project_ro_members');
