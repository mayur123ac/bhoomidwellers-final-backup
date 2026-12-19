-- CP Expiry Timeline: add 'expired' to the channel_partners status CHECK.
-- Idempotent: safe to re-run.

BEGIN;

ALTER TABLE channel_partners DROP CONSTRAINT IF EXISTS channel_partners_status_check;
ALTER TABLE channel_partners ADD CONSTRAINT channel_partners_status_check
  CHECK (status IN ('active', 'inactive', 'expired'));

COMMIT;
