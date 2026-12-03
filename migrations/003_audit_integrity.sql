-- Keyed audit integrity and external anchor state.
ALTER TABLE audit_log ADD COLUMN hash_version TEXT NOT NULL DEFAULT 'sha256';
ALTER TABLE audit_log ADD COLUMN key_id TEXT;
ALTER TABLE audit_log ADD COLUMN anchor_state TEXT NOT NULL DEFAULT 'local'
  CHECK (anchor_state IN ('local','pending','anchored','failed'));
ALTER TABLE audit_log ADD COLUMN anchored_at TEXT;

CREATE TABLE audit_anchors (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  head_id INTEGER NOT NULL,
  head_hash TEXT NOT NULL,
  key_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','anchored','failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  external_ref TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL,
  anchored_at TEXT,
  UNIQUE (organization_id, sequence)
);

CREATE INDEX audit_anchors_status ON audit_anchors (status, created_at);
CREATE INDEX audit_anchors_org_head ON audit_anchors (organization_id, head_id DESC);
