-- D1 schema for wt-invoice-file-index (Cloudflare D1 / SQLite)
-- Applied to database: wt-invoice-file-index (2197f7f6-551b-4f79-9531-68324ae5f3a1)
-- Tracks every full-resolution media file stored in R2 bucket `wt-invoice-files`
-- so PC Auto-Mirror can sync incrementally via GET /orgs/:orgId/manifest?since=<ms>.

CREATE TABLE IF NOT EXISTS files (
  id             TEXT    NOT NULL,
  org_id         TEXT    NOT NULL,
  r2_key         TEXT    NOT NULL,
  kind           TEXT    NOT NULL,
  invoice_number TEXT    NOT NULL DEFAULT '',
  filename       TEXT    NOT NULL DEFAULT '',
  mime           TEXT    NOT NULL DEFAULT 'application/octet-stream',
  size           INTEGER NOT NULL DEFAULT 0,
  sha256         TEXT    NOT NULL DEFAULT '',
  uploaded_by    TEXT    NOT NULL DEFAULT '',
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_files_org_updated ON files (org_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_files_org_invoice ON files (org_id, invoice_number);
