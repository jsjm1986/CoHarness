-- Keep sidebar waits human-owned. A queued Agent must still be authorized at promotion.
ALTER TABLE harness.browser_profile_queue
  ADD COLUMN requested_control text NOT NULL DEFAULT 'human'
  CHECK (requested_control IN ('human', 'agent'));

-- A human who took over an automation explicitly returns or releases the browser.
ALTER TABLE harness.browser_profile_leases
  ADD COLUMN awaiting_return boolean NOT NULL DEFAULT false
  CHECK (NOT awaiting_return OR control_owner = 'human');

-- Retain active takeovers across an upgrade without pinning ordinary sidebar sessions.
UPDATE harness.browser_profile_leases l SET awaiting_return = true
WHERE l.state = 'held' AND l.control_owner = 'human' AND l.holder_kind = 'session'
  AND EXISTS (
    SELECT 1 FROM harness.browser_profile_audit_events a
    WHERE a.organization_id = l.organization_id AND a.profile_id = l.profile_id AND a.lease_id = l.id
      AND a.event_type = 'lease.handoff' AND a.actor_mode = 'human'
  );
