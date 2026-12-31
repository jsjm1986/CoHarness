-- An organization can already have active shares while using the implicit default policy.
CREATE FUNCTION harness.invalidate_initial_share_policy() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM harness.invalidate_access(NEW.organization_id, '{"sharePolicy":true}'::jsonb);
  RETURN NEW;
END;
$$;

CREATE TRIGGER session_share_policy_created
  AFTER INSERT ON harness.session_share_policies
  FOR EACH ROW EXECUTE FUNCTION harness.invalidate_initial_share_policy();
