-- dsh-v0.3.0-rc.3 stamps this identity after executing its schema/v3.sql.
PRAGMA application_id = 0x44535043;
PRAGMA user_version = 3;
INSERT INTO segments(segment_id, segment_uuid, base_seq)
  VALUES (1, 'f2f50038-c404-4a14-90f4-73c83b482dbc', 0);
INSERT INTO sessions(session_id, header, head_segment_id, inherited_count)
  VALUES ('foreign', '{"id":"foreign","version":4,"createdAt":0,"isSeeded":false,"delegationDepth":0}', 1, 0);
INSERT INTO events(segment_id, seq, type, time, codec, data)
  VALUES (1, 0, 'session/end-seed', 1, 0, '{}');
