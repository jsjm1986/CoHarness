-- Only a publisher's explicit opt-in retains a locator. Existing snapshots stay fixed.
ALTER TABLE harness.artifact_shares
  ADD COLUMN follow_source jsonb,
  ADD COLUMN sync_issue text CHECK (sync_issue IN ('missing','retry'));
CREATE INDEX artifact_follow_due ON harness.artifact_shares(organization_id,id)
  WHERE follow_source IS NOT NULL AND content IS NOT NULL;

CREATE FUNCTION harness.clear_artifact_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.follow_source:=NULL;
  NEW.sync_issue:=NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER clear_artifact_source BEFORE UPDATE OF content ON harness.artifact_shares
  FOR EACH ROW WHEN (NEW.content IS NULL) EXECUTE FUNCTION harness.clear_artifact_source();

-- A withdrawn browser grant retains the reason without retaining the deleted login session.
ALTER TABLE harness.session_share_guests ADD COLUMN viewer_disabled boolean NOT NULL DEFAULT false;
CREATE INDEX link_visits_session ON harness.link_visits(organization_id,share_id) WHERE action='session';
