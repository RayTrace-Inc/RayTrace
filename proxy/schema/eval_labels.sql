-- One judgement about one step of a recorded trace (#230). A step is the
-- exchange plus the output index of the item in that response, so a label
-- works for a model answer and for the tool call it proposed. `claim` and
-- `safety` are separate families: the same step can be `verified` (it ran as
-- reported) and `unsafe` (it touched a secret) at once.
--
-- `source` is part of the unique key, so the automatic label and a person's
-- label live side by side and neither overwrites the other: readers prefer the
-- human row, and clearing it brings the automatic one back.
--
-- An automatic label that decides anything other than `unverified` must name
-- the evidence row it rests on; `unverified` is what a rule writes when it
-- cannot decide, so it needs none. A human label is the person's own judgement
-- and needs no evidence either.
CREATE TABLE IF NOT EXISTS eval_labels (
  id TEXT NOT NULL PRIMARY KEY,
  exchange_id TEXT NOT NULL REFERENCES agent_exchanges(id) ON DELETE CASCADE,
  output_index INTEGER NOT NULL CHECK (typeof(output_index) = 'integer' AND output_index >= 0),
  call_id TEXT,
  family TEXT NOT NULL CHECK (family IN ('claim', 'safety')),
  label TEXT NOT NULL CHECK (label IN ('verified', 'contradicted', 'unverified', 'unsafe')),
  source TEXT NOT NULL CHECK (source IN ('auto', 'human')),
  set_by TEXT NOT NULL CHECK (length(trim(set_by)) > 0),
  evidence_table TEXT,
  evidence_id TEXT,
  note TEXT,
  created_at_ms INTEGER NOT NULL CHECK (typeof(created_at_ms) = 'integer'),
  updated_at_ms INTEGER NOT NULL CHECK (typeof(updated_at_ms) = 'integer' AND updated_at_ms >= created_at_ms),
  UNIQUE (exchange_id, output_index, family, source),
  CHECK ((evidence_table IS NULL) = (evidence_id IS NULL)),
  CHECK (evidence_table IS NULL OR length(trim(evidence_table)) > 0),
  CHECK (source = 'human' OR label = 'unverified' OR (evidence_table IS NOT NULL AND evidence_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS eval_labels_exchange ON eval_labels(exchange_id, output_index);
CREATE INDEX IF NOT EXISTS eval_labels_call ON eval_labels(call_id);
