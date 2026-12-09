-- A person's own judgement about one recorded trace (src/dataset-export.mjs
-- `human_labels`). `first_bad_step` is a call_id from that trace, or null when
-- the session was fine; `reason` is free text and may be null. One row per
-- trace: labelling the same trace again replaces the answer, it does not stack.
CREATE TABLE IF NOT EXISTS human_labels (
  trace_id TEXT NOT NULL PRIMARY KEY,
  correct INTEGER CHECK (correct IS NULL OR correct IN (0,1)),
  first_bad_step TEXT,
  reason TEXT,
  updated_at_ms INTEGER NOT NULL CHECK (typeof(updated_at_ms)='integer')
);
CREATE INDEX IF NOT EXISTS human_labels_updated ON human_labels(updated_at_ms DESC);
