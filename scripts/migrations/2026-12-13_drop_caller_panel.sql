-- Drop Caller Panel tables and FK column
-- Applied AFTER the UI/API removal is deployed.
-- Safe to run multiple times (IF EXISTS guards on all statements).

ALTER TABLE call_sessions DROP COLUMN IF EXISTS caller_lead_id;
DROP TABLE IF EXISTS caller_follow_ups CASCADE;
DROP TABLE IF EXISTS caller_leads CASCADE;
DROP TABLE IF EXISTS caller_upload_batches CASCADE;
