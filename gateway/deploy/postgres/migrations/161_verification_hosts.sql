-- Dedicated verification machines have their own identities, tasks and operator grants.
CREATE TABLE harness.verification_hosts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES harness.organizations(id) ON DELETE CASCADE,
  node_id uuid NOT NULL,
  public_id bigint GENERATED ALWAYS AS IDENTITY,
  revision bigint NOT NULL DEFAULT 1,
  enabled boolean NOT NULL DEFAULT false,
  host text NOT NULL CHECK (length(host) BETWEEN 1 AND 256),
  configuration jsonb NOT NULL CHECK (jsonb_typeof(configuration)='object'),
  UNIQUE (organization_id,public_id),
  UNIQUE (organization_id,id),
  FOREIGN KEY (node_id,organization_id) REFERENCES harness.compute_nodes(id,organization_id) ON DELETE CASCADE
);

CREATE TABLE harness.verification_host_grants (
  organization_id uuid NOT NULL,
  host_id uuid NOT NULL,
  project_id uuid NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY (organization_id,host_id,project_id,user_id),
  FOREIGN KEY (organization_id,host_id) REFERENCES harness.verification_hosts(organization_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,organization_id) REFERENCES harness.projects(id,organization_id) ON DELETE CASCADE,
  FOREIGN KEY (user_id,organization_id) REFERENCES harness.users(id,organization_id) ON DELETE CASCADE
);

-- Serialize registrations in both directions. An SSH login prefix and DNS case
-- differences cannot turn a registered target into a verification machine.
CREATE FUNCTION harness.verification_address(value text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $$ SELECT lower(rtrim(regexp_replace(value,'^.*@',''),'.')) $$;
CREATE UNIQUE INDEX verification_host_address ON harness.verification_hosts(organization_id,harness.verification_address(host));

CREATE FUNCTION harness.separate_verification_host() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  address text;
BEGIN
  IF TG_TABLE_NAME='compute_nodes' THEN
    address := harness.verification_address(NEW.name::text);
  ELSE
    address := harness.verification_address(NEW.host);
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id::text || '/verification/' || address,0));
  IF TG_TABLE_NAME='verification_hosts' THEN
    IF EXISTS (SELECT FROM harness.ssh_targets WHERE organization_id=NEW.organization_id AND harness.verification_address(host)=address)
      OR EXISTS (SELECT FROM harness.compute_nodes WHERE organization_id=NEW.organization_id AND harness.verification_address(name::text)=address) THEN
      RAISE EXCEPTION 'machine is already registered for ordinary use' USING ERRCODE='23505';
    END IF;
  ELSIF EXISTS (SELECT FROM harness.verification_hosts WHERE organization_id=NEW.organization_id AND harness.verification_address(host)=address) THEN
    RAISE EXCEPTION 'machine is reserved for verification' USING ERRCODE='23505';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reserve_verification_machine BEFORE INSERT OR UPDATE OF host ON harness.verification_hosts
  FOR EACH ROW EXECUTE FUNCTION harness.separate_verification_host();
CREATE TRIGGER disallow_verification_ssh BEFORE INSERT OR UPDATE OF host ON harness.ssh_targets
  FOR EACH ROW EXECUTE FUNCTION harness.separate_verification_host();
CREATE TRIGGER disallow_verification_node BEFORE INSERT OR UPDATE OF name ON harness.compute_nodes
  FOR EACH ROW EXECUTE FUNCTION harness.separate_verification_host();

-- A verification revocation must never disconnect ordinary SSH, web or
-- terminal sessions. Live grants require a matching LISTEN-backed watch.
CREATE FUNCTION harness.notify_verification_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner_id uuid;
BEGIN
  IF TG_TABLE_NAME='verification_hosts' THEN
    owner_id := OLD.node_id;
  ELSE
    SELECT node_id INTO owner_id FROM harness.verification_hosts
      WHERE organization_id=OLD.organization_id AND id=OLD.host_id;
  END IF;
  IF owner_id IS NOT NULL THEN
    PERFORM pg_notify('harness_verification_changed',owner_id::text);
  END IF;
  RETURN COALESCE(NEW,OLD);
END;
$$;
CREATE TRIGGER verification_machine_changes AFTER UPDATE OR DELETE ON harness.verification_hosts
  FOR EACH ROW EXECUTE FUNCTION harness.notify_verification_changed();
CREATE TRIGGER verification_grant_changes AFTER UPDATE OR DELETE ON harness.verification_host_grants
  FOR EACH ROW EXECUTE FUNCTION harness.notify_verification_changed();
