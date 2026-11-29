CREATE TABLE node_content.project_decisions (
  organization_id uuid NOT NULL, runtime_id uuid NOT NULL, project_id uuid NOT NULL,
  runtime_namespace text GENERATED ALWAYS AS (runtime_id::text) STORED,
  decision_id text NOT NULL CHECK (decision_id <> ''), session_id text NOT NULL, root_session_id text NOT NULL,
  call_id text NOT NULL, questions json NOT NULL, scope_id text,
  opened_seq bigint NOT NULL CHECK (opened_seq >= 0),
  version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'received', 'adopted')),
  adopted_event_seq bigint, adopted_batch_id uuid,
  opening_turn integer, opening_step integer, continuation_turn integer, continuation_seq bigint,
  historical boolean NOT NULL DEFAULT false,
  continuation text NOT NULL DEFAULT 'pending' CHECK (continuation IN ('pending','completed','needs-review')),
  PRIMARY KEY (organization_id,runtime_id,decision_id),
  UNIQUE (organization_id,runtime_id,session_id,call_id),
  FOREIGN KEY (organization_id,runtime_namespace,session_id)
    REFERENCES node_content.conversation_sessions(organization_id,runtime_namespace,id) ON DELETE CASCADE,
  CHECK (version>1 OR state='open'),
  CHECK ((state='adopted') = (adopted_event_seq IS NOT NULL)),
  CHECK ((state='adopted') = (adopted_batch_id IS NOT NULL))
);
CREATE INDEX project_decision_roots ON node_content.project_decisions(organization_id,runtime_id,root_session_id,session_id);
CREATE INDEX project_decision_pending ON node_content.project_decisions
  (organization_id,runtime_id,project_id,session_id COLLATE "C",opened_seq,decision_id COLLATE "C")
  WHERE NOT historical AND continuation='pending' AND state IN ('received','adopted');

-- A command receipt survives withdrawal, replacement and adoption of its answer.
CREATE TABLE node_content.project_decision_versions (
  organization_id uuid NOT NULL, runtime_id uuid NOT NULL, decision_id text NOT NULL,
  version integer NOT NULL CHECK (version > 1), submission_id text NOT NULL,
  actor_id uuid NOT NULL, actor_public_id bigint NOT NULL CHECK (actor_public_id > 0),
  action text NOT NULL CHECK (action IN ('answer','withdraw','invalidate')),
  answers json, reason text, input_id uuid, participant json, recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id,runtime_id,decision_id,version),
  UNIQUE (organization_id,runtime_id,submission_id),
  FOREIGN KEY (organization_id,runtime_id,decision_id)
    REFERENCES node_content.project_decisions(organization_id,runtime_id,decision_id) ON DELETE CASCADE,
  CHECK ((action='answer') = (answers IS NOT NULL)),
  CHECK ((action='answer') = (input_id IS NOT NULL)),
  CHECK ((action='answer') = (participant IS NOT NULL)),
  CHECK ((action='invalidate') = (reason IS NOT NULL))
);
