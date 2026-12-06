-- 2026-12-06_cp_feedback_activity.sql
--
-- Incremental (?since=) sync for CP Feedback, the same model CP Chat uses.
-- Requires 2026-12-06_cp_feedback.sql.
--
-- A feedback thread changes after it is created: replies, edits, soft deletes
-- and reactions all change what a viewer should see. CP Chat's delta query can
-- key on sent_at/edited_at because a chat message is one row; a feedback thread
-- is four tables. So each thread carries last_activity_at, bumped by triggers on
-- every write that changes the thread, and the delta query is one indexed range
-- scan on it.
--
-- Additive only: one column (backfilled from created_at for existing rows), one
-- index, three triggers. Nothing existing is dropped or rewritten.
-- Idempotent. Transactional. Rollback block at the bottom.

BEGIN;

ALTER TABLE cp_feedback
  ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;

-- Existing rows: the most recent thing that happened to the thread.
UPDATE cp_feedback f
   SET last_activity_at = GREATEST(
         f.created_at,
         COALESCE(f.edited_at, f.created_at),
         COALESCE(f.deleted_at, f.created_at),
         COALESCE((SELECT max(GREATEST(r.created_at,
                                       COALESCE(r.edited_at, r.created_at),
                                       COALESCE(r.deleted_at, r.created_at)))
                     FROM cp_feedback_replies r WHERE r.feedback_id = f.id), f.created_at))
 WHERE f.last_activity_at IS NULL;

ALTER TABLE cp_feedback ALTER COLUMN last_activity_at SET DEFAULT NOW();
ALTER TABLE cp_feedback ALTER COLUMN last_activity_at SET NOT NULL;

-- ── Bump on the thread row itself (edit, soft delete) ───────────────────────
CREATE OR REPLACE FUNCTION cp_feedback_touch_self() RETURNS trigger AS $$
BEGIN
  NEW.last_activity_at := GREATEST(NOW(), OLD.last_activity_at);
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_touch_self ON cp_feedback;
CREATE TRIGGER trg_cp_feedback_touch_self
  BEFORE UPDATE ON cp_feedback
  FOR EACH ROW
  WHEN (NEW.comment    IS DISTINCT FROM OLD.comment
     OR NEW.edited_at  IS DISTINCT FROM OLD.edited_at
     OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at)
  EXECUTE FUNCTION cp_feedback_touch_self();

-- ── Bump the parent thread from replies and reactions ───────────────────────
CREATE OR REPLACE FUNCTION cp_feedback_touch_parent() RETURNS trigger AS $$
DECLARE
  rec RECORD;
  fid UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  -- Nested IF, not `AND`: PL/pgSQL does not short-circuit.
  IF TG_TABLE_NAME = 'cp_feedback_replies' THEN
    fid := rec.feedback_id;
  ELSE
    IF rec.feedback_id IS NOT NULL THEN
      fid := rec.feedback_id;
    ELSE
      SELECT r.feedback_id INTO fid FROM cp_feedback_replies r WHERE r.id = rec.reply_id;
    END IF;
  END IF;
  IF fid IS NOT NULL THEN
    UPDATE cp_feedback SET last_activity_at = GREATEST(NOW(), last_activity_at) WHERE id = fid;
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_replies_touch_parent ON cp_feedback_replies;
CREATE TRIGGER trg_cp_feedback_replies_touch_parent
  AFTER INSERT OR UPDATE ON cp_feedback_replies
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_touch_parent();

DROP TRIGGER IF EXISTS trg_cp_feedback_reactions_touch_parent ON cp_feedback_reactions;
CREATE TRIGGER trg_cp_feedback_reactions_touch_parent
  AFTER INSERT OR UPDATE OR DELETE ON cp_feedback_reactions
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_touch_parent();

-- ── Index for the delta scan ────────────────────────────────────────────────
CREATE INDEX IF NOT EXISTS idx_cp_feedback_org_cp_activity
  ON cp_feedback (organization_id, channel_partner_id, last_activity_at DESC);
CREATE INDEX IF NOT EXISTS idx_cp_feedback_org_lead_activity
  ON cp_feedback (organization_id, lead_id, last_activity_at DESC);

COMMIT;

-- ── ROLLBACK (manual) ───────────────────────────────────────────────────────
-- BEGIN;
-- DROP TRIGGER IF EXISTS trg_cp_feedback_reactions_touch_parent ON cp_feedback_reactions;
-- DROP TRIGGER IF EXISTS trg_cp_feedback_replies_touch_parent ON cp_feedback_replies;
-- DROP TRIGGER IF EXISTS trg_cp_feedback_touch_self ON cp_feedback;
-- DROP FUNCTION IF EXISTS cp_feedback_touch_parent();
-- DROP FUNCTION IF EXISTS cp_feedback_touch_self();
-- DROP INDEX IF EXISTS idx_cp_feedback_org_cp_activity;
-- DROP INDEX IF EXISTS idx_cp_feedback_org_lead_activity;
-- ALTER TABLE cp_feedback DROP COLUMN IF EXISTS last_activity_at;
-- COMMIT;
