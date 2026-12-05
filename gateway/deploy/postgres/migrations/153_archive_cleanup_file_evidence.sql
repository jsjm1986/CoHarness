-- Predecessor cleanup rows without byte evidence keep their original path.
ALTER TABLE harness.conversation_archive_file_cleanup
  ADD COLUMN expected_sha256 char(64),
  ADD COLUMN expected_bytes bigint CHECK(expected_bytes>=0),
  ADD CHECK((expected_sha256 IS NULL)=(expected_bytes IS NULL));
