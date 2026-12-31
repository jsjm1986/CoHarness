ALTER TABLE harness.session_share_policies ADD COLUMN allow_downloads boolean NOT NULL DEFAULT true;

-- The entry Gateway commits admission before delegating the byte stream to a Host.
CREATE TABLE harness.file_downloads (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id uuid NOT NULL REFERENCES harness.organizations ON DELETE CASCADE,
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  viewer_kind text NOT NULL CHECK (viewer_kind IN ('internal','external')),
  viewer_id text NOT NULL,
  username text NOT NULL,
  source text NOT NULL CHECK (source IN ('workspace','document','session','artifact','browser')),
  resource text NOT NULL,
  node_id text,
  runtime_id text,
  scope text,
  session_id text,
  share_id uuid,
  revision integer,
  client_ip text,
  status text NOT NULL CHECK (status IN ('started','sent','authorized','denied','failed','interrupted')),
  http_status integer
);
CREATE INDEX download_history ON harness.file_downloads(organization_id,id DESC);
CREATE INDEX download_time ON harness.file_downloads(organization_id,requested_at DESC);

