-- New receipts use UTC. Preserve the database's original zone only when
-- existing immutable approvals prove the retained source matches it.
DO $$
BEGIN
  ALTER FUNCTION harness.personal_document_source_digest(uuid,uuid,uuid) SET TimeZone TO 'UTC';
  IF EXISTS(SELECT FROM harness.personal_document_imports r WHERE r.catalog_digest IS DISTINCT FROM
      harness.personal_document_source_digest(r.organization_id,r.node_id,r.user_id)) THEN
    ALTER FUNCTION harness.personal_document_source_digest(uuid,uuid,uuid) SET TimeZone FROM CURRENT;
    IF EXISTS(SELECT FROM harness.personal_document_imports r WHERE r.catalog_digest IS DISTINCT FROM
        harness.personal_document_source_digest(r.organization_id,r.node_id,r.user_id)) THEN
      RAISE EXCEPTION 'Personal document source does not match its approvals. Verify retained data and use the original approval time zone.'
        USING ERRCODE='23514';
    END IF;
  END IF;
END $$;
