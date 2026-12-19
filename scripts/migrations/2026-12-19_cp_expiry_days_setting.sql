-- CP Expiry Timeline: let each organization set its own expiry window.
-- Default 60 matches the behavior every call site already had hardcoded.
-- Idempotent: safe to re-run.

ALTER TABLE organization_settings
  ADD COLUMN IF NOT EXISTS cp_expiry_days INTEGER NOT NULL DEFAULT 60
    CHECK (cp_expiry_days BETWEEN 7 AND 365);
