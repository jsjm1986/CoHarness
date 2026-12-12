-- The coordinator scopes resource_key to the organization but stores the node UUID separately.
-- Migration 082 only recognized the older organization/node spelling in the node column.
WITH holders AS (
  SELECT resource_key,holder_json->'runtime' AS runtime FROM harness.desktop_grants
  UNION ALL
  SELECT resource_key,holder_json->'runtime' FROM harness.desktop_queue
), observations AS (
  SELECT n.organization_id,n.id AS node_id,h.runtime->>'kind' AS kind,
    (h.runtime->>'id')::bigint AS public_id,(h.runtime->>'generation')::bigint AS generation
  FROM holders h
  JOIN harness.desktop_resources r ON r.resource_key=h.resource_key
  JOIN harness.compute_nodes n ON r.node=n.id::text AND starts_with(r.resource_key,n.organization_id::text || '/')
  WHERE h.runtime->>'kind' IN ('user','project')
), owners AS (
  SELECT v.organization_id,v.node_id,v.kind,COALESCE(u.id,p.id) AS owner_id,max(v.generation) AS generation
  FROM observations v
  LEFT JOIN harness.users u ON v.kind='user' AND u.organization_id=v.organization_id AND u.public_id=v.public_id
  LEFT JOIN harness.projects p ON v.kind='project' AND p.organization_id=v.organization_id AND p.public_id=v.public_id
  WHERE COALESCE(u.id,p.id) IS NOT NULL AND v.public_id>0 AND v.generation>=0
  GROUP BY v.organization_id,v.node_id,v.kind,COALESCE(u.id,p.id)
)
INSERT INTO harness.runtime_owner_generations AS current(organization_id,node_id,owner_kind,owner_id,last_generation)
  SELECT organization_id,node_id,kind,owner_id,generation FROM owners
  ON CONFLICT(organization_id,node_id,owner_kind,owner_id) DO UPDATE
  SET last_generation=excluded.last_generation WHERE current.last_generation<excluded.last_generation;
