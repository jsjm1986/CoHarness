/**
 * Select the latest title owned by this session without rewriting its immutable creation header.
 * The event column can contain escaped NULs that PostgreSQL cannot decode into text.
 * @param schema - database holding both the session and its log.
 * @param row - local SQL alias for the visible session.
 * @returns a lateral join exposing the current title as latest.title.
 */
export function directoryTitleJoin(schema: 'harness' | 'node_content', row: 'r' | 'c'): string {
  return `LEFT JOIN LATERAL (
    SELECT CASE WHEN strpos(e.event::text,chr(92)||'u0000')=0
      THEN ${schema}.human_session_title(e.event #>> '{data,title}') END AS title
    FROM ${schema}.conversation_events e
    WHERE e.organization_id=${row}.organization_id AND e.runtime_namespace=${row}.runtime_namespace
      AND e.session_id=${row}.id AND e.event_type='session/title'
      AND e.seq>=COALESCE(${row}.seed_length,0)
    ORDER BY e.seq DESC LIMIT 1
  ) latest ON true`
}
