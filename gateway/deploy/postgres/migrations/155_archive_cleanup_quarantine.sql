UPDATE harness.conversation_archive_file_cleanup
SET lease_until=NULL,
    next_attempt_at='infinity',
    last_error='Archive cleanup requires the attachment digest and byte length recorded before purge.'
WHERE expected_sha256 IS NULL OR expected_bytes IS NULL;
