-- One ticket orders the entire resource set. A confirmed reservation lives
-- until explicit release or proof that its owning process tree has stopped.
CREATE TABLE harness.shared_resource_queue (
  organization_id uuid NOT NULL,
  node_id uuid NOT NULL,
  runtime_kind text NOT NULL CHECK (runtime_kind IN ('user', 'project')),
  runtime_public_id bigint NOT NULL,
  generation bigint NOT NULL,
  ticket bigint GENERATED ALWAYS AS IDENTITY,
  reservation_id uuid NOT NULL DEFAULT gen_random_uuid(),
  resource_keys text[] NOT NULL CHECK (cardinality(resource_keys) > 0),
  confirm_by timestamptz,
  PRIMARY KEY (organization_id, node_id, ticket),
  UNIQUE (reservation_id),
  FOREIGN KEY (organization_id, node_id, runtime_kind, runtime_public_id, generation)
    REFERENCES harness.node_resource_runtimes(organization_id, node_id, runtime_kind, runtime_public_id, generation)
    ON DELETE CASCADE
);
