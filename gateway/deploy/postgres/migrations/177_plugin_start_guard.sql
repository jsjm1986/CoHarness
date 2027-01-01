-- One node-local record per Runtime assignment. SQL NULL means no guarded selection.
ALTER TABLE harness.instances ADD COLUMN plugin_start_guard jsonb
  CHECK (plugin_start_guard IS NULL OR (
    jsonb_typeof(plugin_start_guard) = 'object'
    AND plugin_start_guard->>'phase' IN ('editing', 'pending', 'testing', 'paused')
    AND octet_length(plugin_start_guard::text) <= 4096
  ) IS TRUE);
