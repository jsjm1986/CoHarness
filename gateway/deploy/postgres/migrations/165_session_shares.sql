-- Time-bounded external session sharing governance, grants, guest cookies, and instant invalidation triggers.

CREATE TABLE harness.session_share_policies (
  organization_id uuid PRIMARY KEY REFERENCES harness.organizations(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT true,
  allow_guest_links boolean NOT NULL DEFAULT true,
  allow_personal_shares boolean NOT NULL DEFAULT true,
  allow_rw_shares boolean NOT NULL DEFAULT true,
  max_ttl_seconds integer NOT NULL DEFAULT 86400 CHECK (max_ttl_seconds BETWEEN 300 AND 604800),
  default_ttl_seconds integer NOT NULL DEFAULT 3600 CHECK (default_ttl_seconds BETWEEN 300 AND max_ttl_seconds),
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by_user_id uuid REFERENCES harness.users(id) ON DELETE SET NULL
);

CREATE TABLE harness.session_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  runtime_id uuid NOT NULL REFERENCES harness.runtime_environments(id) ON DELETE CASCADE,
  runtime_kind text NOT NULL CHECK (runtime_kind IN ('user', 'project')),
  owner_user_id uuid REFERENCES harness.users(id) ON DELETE CASCADE,
  project_id uuid REFERENCES harness.projects(id) ON DELETE CASCADE,
  session_id text NOT NULL CHECK (length(session_id) BETWEEN 1 AND 512),
  session_title text,
  sharer_user_id uuid NOT NULL REFERENCES harness.users(id) ON DELETE CASCADE,
  audience_kind text NOT NULL CHECK (audience_kind IN ('guest', 'user')),
  target_user_id uuid REFERENCES harness.users(id) ON DELETE CASCADE,
  mode text NOT NULL CHECK (mode IN ('ro', 'rw')),
  token_hash bytea NOT NULL UNIQUE,
  token_prefix text NOT NULL CHECK (length(token_prefix) BETWEEN 4 AND 32),
  passcode_hash text,
  label text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  revoked_by_user_id uuid REFERENCES harness.users(id) ON DELETE SET NULL,
  revoke_reason text CHECK (revoke_reason IS NULL OR revoke_reason IN ('sharer', 'admin', 'policy', 'expired')),
  last_accessed_at timestamptz,
  access_count integer NOT NULL DEFAULT 0 CHECK (access_count >= 0),
  last_accessor_label text,
  CHECK (
    (runtime_kind = 'user' AND owner_user_id IS NOT NULL AND project_id IS NULL)
    OR (runtime_kind = 'project' AND project_id IS NOT NULL AND owner_user_id IS NULL)
  ),
  CHECK (
    (audience_kind = 'guest' AND target_user_id IS NULL)
    OR (audience_kind = 'user' AND target_user_id IS NOT NULL)
  ),
  CHECK (expires_at > created_at)
);

CREATE INDEX session_shares_runtime_session_idx
  ON harness.session_shares (organization_id, runtime_id, session_id)
  WHERE revoked_at IS NULL;

CREATE INDEX session_shares_sharer_idx
  ON harness.session_shares (organization_id, sharer_user_id, created_at DESC)
  WHERE revoked_at IS NULL;

CREATE INDEX session_shares_target_user_idx
  ON harness.session_shares (organization_id, target_user_id, expires_at)
  WHERE revoked_at IS NULL AND target_user_id IS NOT NULL;

CREATE INDEX session_shares_org_expires_idx
  ON harness.session_shares (organization_id, expires_at)
  WHERE revoked_at IS NULL;

CREATE TABLE harness.session_share_guests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  share_id uuid NOT NULL REFERENCES harness.session_shares(id) ON DELETE CASCADE,
  cookie_hash bytea NOT NULL UNIQUE,
  guest_name text NOT NULL CHECK (length(guest_name) BETWEEN 1 AND 64),
  source_ip inet,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);

CREATE INDEX session_share_guests_share_idx
  ON harness.session_share_guests (organization_id, share_id)
  WHERE revoked_at IS NULL;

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
    -- Sliding expiry/last-seen writes and cleanup of already dead tokens are not revocations.
    IF OLD.revoked_at IS NOT NULL OR OLD.expires_at<=now() OR OLD.absolute_expires_at<=now()
      OR (TG_OP='UPDATE' AND NEW.revoked_at IS NULL
        AND NEW.expires_at>=OLD.expires_at AND NEW.absolute_expires_at>=OLD.absolute_expires_at)
      THEN RETURN COALESCE(NEW,OLD); END IF;
  ELSIF TG_TABLE_NAME='conversation_sessions' AND TG_OP='UPDATE' THEN
    -- Closing a durable conversation preserves read access; deleting it does not.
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
        -- Personal runtimes may hold directory grants for this project too.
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

CREATE TRIGGER session_share_policies_access
  BEFORE UPDATE OF enabled,allow_guest_links,allow_personal_shares,allow_rw_shares,max_ttl_seconds OR DELETE
  ON harness.session_share_policies
  FOR EACH ROW EXECUTE FUNCTION harness.capture_access_invalidation('enabled,allow_guest_links,allow_personal_shares,allow_rw_shares,max_ttl_seconds');

CREATE TRIGGER session_shares_access
  BEFORE UPDATE OF revoked_at,expires_at,mode OR DELETE
  ON harness.session_shares
  FOR EACH ROW EXECUTE FUNCTION harness.capture_access_invalidation('revoked_at,expires_at,mode');

CREATE TRIGGER session_share_guests_access
  BEFORE UPDATE OF revoked_at,expires_at OR DELETE
  ON harness.session_share_guests
  FOR EACH ROW EXECUTE FUNCTION harness.capture_access_invalidation('revoked_at,expires_at');
