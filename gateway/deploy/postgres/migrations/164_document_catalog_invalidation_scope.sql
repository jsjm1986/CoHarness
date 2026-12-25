-- Tag document_catalog invalidations so active document downloads/transfers still
-- cancel immediately without tearing down unrelated chat/event streams or
-- self-cancelling the mutating trash/restore/move response itself.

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
  END IF;

  CASE TG_TABLE_NAME
    WHEN 'organizations' THEN
      PERFORM harness.invalidate_access(OLD.id,'{}'::jsonb);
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
