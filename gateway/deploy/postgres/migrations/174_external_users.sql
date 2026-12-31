-- External identities cannot be principals of an internal workspace or member of an organization.
CREATE TABLE harness.external_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations ON DELETE CASCADE,
  username text NOT NULL CHECK (char_length(username) BETWEEN 2 AND 40),
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
CREATE UNIQUE INDEX external_username ON harness.external_users(organization_id,lower(username));
CREATE TABLE harness.external_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES harness.external_users ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL
);
CREATE INDEX external_session_owner ON harness.external_sessions(user_id);
CREATE TABLE harness.external_attempts (
  organization_id uuid NOT NULL REFERENCES harness.organizations ON DELETE CASCADE,
  bucket text NOT NULL,
  username text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX external_login_source ON harness.external_attempts(organization_id,bucket,occurred_at);
CREATE VIEW harness.link_identities AS
SELECT u.organization_id,'external'::text AS kind,s.id AS session_id,u.id AS user_id,
  u.username,s.token_hash,s.expires_at,NULL::bigint AS account
FROM harness.external_users u JOIN harness.external_sessions s ON s.user_id=u.id
JOIN harness.organizations o ON o.id=u.organization_id AND o.status='active'
WHERE u.disabled_at IS NULL AND s.expires_at>now()
UNION ALL
SELECT u.organization_id,'internal',s.id,u.id,u.username::text,s.token_hash,
  least(s.expires_at,s.absolute_expires_at),u.public_id
FROM harness.auth_sessions s JOIN harness.users u ON u.id=s.user_id AND s.organization_id=u.organization_id
JOIN harness.organizations o ON o.id=u.organization_id AND o.status='active'
JOIN harness.memberships m ON m.organization_id=u.organization_id AND m.user_id=u.id AND m.status='active'
JOIN harness.password_credentials c ON c.user_id=u.id AND NOT c.must_change_password
WHERE s.revoked_at IS NULL AND s.expires_at>now() AND s.absolute_expires_at>now() AND u.status='active' AND u.deleted_at IS NULL;

ALTER TABLE harness.session_share_guests
  ADD COLUMN viewer_kind text CHECK (viewer_kind IN ('internal','external')),
  ADD COLUMN viewer_session uuid;
UPDATE harness.session_share_guests SET revoked_at=now() WHERE revoked_at IS NULL;
ALTER TABLE harness.session_share_guests ADD CONSTRAINT identified_guest
  CHECK (revoked_at IS NOT NULL OR (viewer_kind IS NOT NULL AND viewer_session IS NOT NULL));
CREATE INDEX session_viewer ON harness.session_share_guests(organization_id,viewer_kind,viewer_session) WHERE revoked_at IS NULL;

CREATE TABLE harness.link_visits (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES harness.organizations ON DELETE CASCADE,
  viewer_kind text NOT NULL CHECK (viewer_kind IN ('internal','external')),
  viewer_id uuid NOT NULL,
  share_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('session','view','download')),
  revision integer,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX link_visits_viewer ON harness.link_visits(organization_id,viewer_id,id DESC);
CREATE INDEX link_visits_recent ON harness.link_visits(organization_id,id DESC);
