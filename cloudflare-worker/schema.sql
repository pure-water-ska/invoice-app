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


-- All-device activity, login, and error logs for Admin online viewing (180-day retention).
CREATE TABLE IF NOT EXISTS device_logs (
  org_id      TEXT    NOT NULL,
  id          TEXT    NOT NULL,
  kind        TEXT    NOT NULL,
  device_id   TEXT    NOT NULL DEFAULT '',
  device_name TEXT    NOT NULL DEFAULT '',
  user_id     TEXT    NOT NULL DEFAULT '',
  username    TEXT    NOT NULL DEFAULT '',
  action      TEXT    NOT NULL DEFAULT '',
  page        TEXT    NOT NULL DEFAULT '',
  message     TEXT    NOT NULL DEFAULT '',
  detail_json TEXT    NOT NULL DEFAULT '{}',
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_logs_org_created ON device_logs (org_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_org_kind_created ON device_logs (org_id, kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_logs_org_device_created ON device_logs (org_id, device_name, created_at DESC);


-- Price history timeline (migrated off Firestore single-doc 1 MiB limit, 0 Firestore quota).
CREATE TABLE IF NOT EXISTS price_history (
  org_id          TEXT    NOT NULL,
  id              TEXT    NOT NULL,
  product_id      TEXT    NOT NULL DEFAULT '',
  customer_id     TEXT    NOT NULL DEFAULT '',
  shipping_method TEXT    NOT NULL DEFAULT '',
  price           REAL    NOT NULL DEFAULT 0,
  changed_at      TEXT    NOT NULL DEFAULT '',
  payload_json    TEXT    NOT NULL DEFAULT '{}',
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_ph_org_updated ON price_history (org_id, updated_at, id);
CREATE INDEX IF NOT EXISTS idx_ph_org_changed ON price_history (org_id, changed_at DESC);


-- Per-PC daily Firestore Write & Read quota summaries + health snapshot (90-day retention).
CREATE TABLE IF NOT EXISTS quota_stats (
  org_id       TEXT    NOT NULL,
  device_id    TEXT    NOT NULL,
  day          TEXT    NOT NULL,
  device_name  TEXT    NOT NULL DEFAULT '',
  app_version  TEXT    NOT NULL DEFAULT '',
  writes_total INTEGER NOT NULL DEFAULT 0,
  reads_total  INTEGER NOT NULL DEFAULT 0,
  writes_json  TEXT    NOT NULL DEFAULT '{}',
  reads_json   TEXT    NOT NULL DEFAULT '{}',
  health_json  TEXT    NOT NULL DEFAULT '{}',
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (org_id, device_id, day)
);

CREATE INDEX IF NOT EXISTS idx_quota_org_day ON quota_stats (org_id, day DESC);


-- Admin on-demand remote diagnostic log request tickets (fulfilled by target PC → R2 JSON).
CREATE TABLE IF NOT EXISTS diag_requests (
  org_id        TEXT    NOT NULL,
  id            TEXT    NOT NULL,
  target_device TEXT    NOT NULL,
  from_date     TEXT    NOT NULL DEFAULT '',
  to_date       TEXT    NOT NULL DEFAULT '',
  options_json  TEXT    NOT NULL DEFAULT '{}',
  requested_by  TEXT    NOT NULL DEFAULT '',
  status        TEXT    NOT NULL DEFAULT 'pending',
  r2_file_id    TEXT    NOT NULL DEFAULT '',
  file_size     INTEGER NOT NULL DEFAULT 0,
  app_version   TEXT    NOT NULL DEFAULT '',
  error_msg     TEXT    NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL,
  completed_at  INTEGER,
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS idx_diag_org_status ON diag_requests (org_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_diag_org_target ON diag_requests (org_id, target_device, status);


-- Write-only organization secrets (e.g., optional Gemini API key for Slip OCR).
-- Never returned by GET; never stored in Firestore or local backups.
CREATE TABLE IF NOT EXISTS org_secrets (
  org_id     TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  value      TEXT    NOT NULL,
  tail       TEXT    NOT NULL DEFAULT '',
  updated_by TEXT    NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, name)
);


