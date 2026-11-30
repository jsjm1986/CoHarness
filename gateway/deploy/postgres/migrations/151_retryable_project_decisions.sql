-- Earlier writers parked failed or stopped turns even before any tool
-- ran. Reclassify only the exact linked turn with a committed closure and no
-- tool evidence. User cancellation remains in the Session log for the Host.
WITH recoverable AS (
  SELECT d.organization_id,d.runtime_id,d.decision_id
  FROM harness.project_decisions d
  JOIN harness.conversation_events marker
    ON (marker.organization_id,marker.runtime_namespace,marker.session_id,marker.seq)=
       (d.organization_id,d.runtime_namespace,d.session_id,d.continuation_seq)
    AND marker.event_type='project-question/continuation'
    AND marker.event #>> '{data,decisionId}'=d.decision_id
    AND marker.event #>> '{data,version}'=d.version::text
    AND marker.event #>> '{data,adoptedEventSeq}'=d.adopted_event_seq::text
    AND marker.event #>> '{data,turn}'=d.continuation_turn::text
  JOIN LATERAL (
    SELECT e.seq,e.event_type,e.event
    FROM harness.conversation_events e
    WHERE (e.organization_id,e.runtime_namespace,e.session_id)=
          (d.organization_id,d.runtime_namespace,d.session_id)
      AND e.seq>marker.seq AND e.event_type IN ('turn/start','turn/end')
    ORDER BY e.seq LIMIT 1
  ) closing ON closing.event_type='turn/end'
    AND closing.event #>> '{data,turn}'=d.continuation_turn::text
  WHERE d.state='adopted' AND d.continuation='needs-review' AND NOT d.historical
    AND (closing.event #>> '{data,reason,kind}'='error'
      OR (closing.event #>> '{data,reason,kind}'='aborted'
        AND closing.event #>> '{data,reason,reason,kind}' IN ('user','disposed')))
    AND NOT EXISTS (SELECT FROM harness.project_content_placement p
      WHERE (p.organization_id,p.runtime_id)=(d.organization_id,d.runtime_id))
    AND NOT EXISTS (SELECT FROM harness.project_content_copy_jobs j
      WHERE (j.organization_id,j.runtime_id)=(d.organization_id,d.runtime_id) AND j.published)
    AND NOT EXISTS (
      SELECT FROM harness.conversation_events e
      WHERE (e.organization_id,e.runtime_namespace,e.session_id)=
            (d.organization_id,d.runtime_namespace,d.session_id)
        AND e.seq>marker.seq AND e.event_type IN ('tool/call','tool/result')
        AND (e.seq<closing.seq OR e.event #>> '{data,turn}'=d.continuation_turn::text)
    )
)
UPDATE harness.project_decisions d SET continuation='pending'
FROM recoverable r
WHERE (d.organization_id,d.runtime_id,d.decision_id)=(r.organization_id,r.runtime_id,r.decision_id)
  AND d.continuation='needs-review';
