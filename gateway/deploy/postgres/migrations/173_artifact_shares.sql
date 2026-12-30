-- A published copy is independent of the source file and the lifetime of its Host process.
CREATE TABLE harness.artifact_shares (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations ON DELETE CASCADE,
  runtime_id uuid NOT NULL REFERENCES harness.runtime_environments ON DELETE CASCADE,
  publisher_id uuid NOT NULL REFERENCES harness.users ON DELETE CASCADE,
  source_hash bytea NOT NULL,
  token_hash bytea UNIQUE NOT NULL,
  filename text NOT NULL,
  content bytea,
  revision integer NOT NULL DEFAULT 1,
  audience text NOT NULL CHECK (audience IN ('guest','user','members')),
  recipient_id uuid REFERENCES harness.users ON DELETE CASCADE,
  passcode_hash text,
  failures integer NOT NULL DEFAULT 0,
  retry_at timestamptz,
  downloadable boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  access_count bigint NOT NULL DEFAULT 0,
  CHECK ((audience='user')=(recipient_id IS NOT NULL)),
  CHECK (passcode_hash IS NULL OR audience='guest'),
  CHECK (revoked_at IS NULL OR content IS NULL)
);
CREATE INDEX artifact_shares_owner ON harness.artifact_shares(organization_id,publisher_id,updated_at DESC);
CREATE INDEX artifact_shares_active ON harness.artifact_shares(organization_id,expires_at) WHERE content IS NOT NULL;

-- Resolve the same computer, membership and space gates for publication and every subsequent access.
CREATE VIEW harness.artifact_spaces AS
SELECT r.organization_id,r.id AS runtime_id,r.node_id,u.id AS user_id,u.public_id AS account,
  CASE WHEN p.id IS NULL THEN 'personal' ELSE 'project:'||p.public_id END AS scope,
  (p.id IS NULL OR m.role='admin' OR pm.access_mode='rw') AS can_publish,
  (p.id IS NOT NULL AND p.owner_user_id=u.id) AS project_owner
FROM harness.runtime_environments r
JOIN harness.compute_nodes n ON n.id=r.node_id AND n.organization_id=r.organization_id AND n.status='active'
JOIN harness.memberships m ON m.organization_id=r.organization_id AND m.status='active'
JOIN harness.users u ON u.id=m.user_id AND u.organization_id=r.organization_id
LEFT JOIN harness.projects p ON r.owner_kind='project' AND p.id=r.owner_id AND p.organization_id=r.organization_id
LEFT JOIN harness.project_members pm ON pm.organization_id=r.organization_id AND pm.project_id=p.id AND pm.user_id=u.id
WHERE r.retired_at IS NULL AND harness.computer_use_allowed(r.organization_id,u.id,r.node_id)
  AND ((r.owner_kind='user' AND r.owner_id=u.id)
    OR (p.status='active' AND p.kind='standard' AND (m.role='admin' OR pm.user_id IS NOT NULL)));

CREATE VIEW harness.available_artifacts AS
SELECT a.*,s.scope FROM harness.artifact_shares a
JOIN harness.artifact_spaces s ON s.organization_id=a.organization_id AND s.runtime_id=a.runtime_id
  AND s.user_id=a.publisher_id AND s.can_publish
LEFT JOIN harness.session_share_policies policy ON policy.organization_id=a.organization_id
WHERE a.revoked_at IS NULL AND a.expires_at>now() AND a.content IS NOT NULL
  AND policy.enabled IS DISTINCT FROM false
  AND (a.audience<>'guest' OR policy.allow_guest_links IS DISTINCT FROM false)
  AND (s.scope<>'personal' OR policy.allow_personal_shares IS DISTINCT FROM false)
  AND a.expires_at<=a.created_at+make_interval(secs=>coalesce(policy.max_ttl_seconds,86400))
  AND (a.recipient_id IS NULL OR EXISTS (SELECT 1 FROM harness.users u JOIN harness.memberships m
    ON m.organization_id=u.organization_id AND m.user_id=u.id AND m.status='active'
    WHERE u.organization_id=a.organization_id AND u.id=a.recipient_id AND u.status='active' AND u.deleted_at IS NULL));

-- Re-enabling a disabled policy, account or membership must not reactivate old links.
CREATE FUNCTION harness.withdraw_artifact_links() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE org uuid;
BEGIN
  org:=CASE WHEN TG_OP='DELETE' THEN OLD.organization_id ELSE NEW.organization_id END;
  UPDATE harness.artifact_shares a SET revoked_at=now(),content=NULL
  WHERE a.organization_id=org AND a.content IS NOT NULL AND a.expires_at>now()
    AND NOT EXISTS (SELECT 1 FROM harness.available_artifacts v WHERE v.id=a.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER withdraw_artifact_policy AFTER INSERT OR UPDATE ON harness.session_share_policies
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
CREATE TRIGGER withdraw_artifact_author AFTER UPDATE OF status,deleted_at ON harness.users
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
CREATE TRIGGER withdraw_artifact_membership AFTER UPDATE OF status,role OR DELETE ON harness.memberships
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
CREATE TRIGGER withdraw_artifact_member AFTER UPDATE OF access_mode OR DELETE ON harness.project_members
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
CREATE TRIGGER withdraw_artifact_computer AFTER UPDATE OF enabled OR DELETE ON harness.computer_use_permissions
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
CREATE TRIGGER withdraw_artifact_project AFTER UPDATE OF status ON harness.projects
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
CREATE TRIGGER withdraw_artifact_runtime AFTER UPDATE OF retired_at ON harness.runtime_environments
  FOR EACH ROW EXECUTE FUNCTION harness.withdraw_artifact_links();
