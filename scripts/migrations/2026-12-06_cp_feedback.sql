-- 2026-12-06_cp_feedback.sql
--
-- Lead-linked CP Feedback. Design: frontend/docs/cp-feedback/architecture.md
--
-- Four new tables, nothing existing is altered, dropped or backfilled:
--   cp_feedback            — a comment by a Sales Manager / Site Head / Admin about
--                            a Channel Partner, written against one of that CP's leads
--   cp_feedback_replies    — replies in a feedback thread. A reply always belongs to
--                            one feedback (the "tag"), and may quote one earlier reply
--   cp_feedback_reactions  — thumbs up / down, one per user per message
--   cp_feedback_reads      — per-user read marker per thread, for unread badges
--
-- Deliberately separate from follow_ups, lead_reminders, site_visits and
-- cp_chat_messages. Nothing here reads or writes those tables.
--
-- Types read off the live schema: organizations.id uuid; channel_partners.id,
-- walkin_enquiries.id, users.id integer. FK convention for new CP tables (see
-- 2026-08-20_cp_chat_and_visits.sql): ON UPDATE CASCADE ON DELETE RESTRICT.
--
-- Deletion model:
--   * Users delete their own messages by SOFT delete (deleted_at). Rows stay, so a
--     thread keeps its shape ("This message was deleted").
--   * A lead hard-delete (lib/leadDeletion.ts) removes cp_feedback by lead_id;
--     replies, reactions and read markers go with it via ON DELETE CASCADE.
--
-- Idempotent. Transactional. Rollback block at the bottom.

BEGIN;

-- ── cp_feedback ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cp_feedback (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     UUID        NOT NULL
    REFERENCES organizations(id)    ON UPDATE CASCADE ON DELETE RESTRICT,
  -- Stored, not derived: keeps the CP the feedback was written about even if the
  -- lead is later re-linked to another CP.
  channel_partner_id  INTEGER     NOT NULL
    REFERENCES channel_partners(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  lead_id             INTEGER     NOT NULL
    REFERENCES walkin_enquiries(id) ON UPDATE CASCADE ON DELETE RESTRICT,
  author_user_id      INTEGER     NOT NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE RESTRICT,
  -- Role at the time of writing; users.role can change later.
  author_role         TEXT        NOT NULL,
  comment             TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at           TIMESTAMPTZ NULL,
  deleted_at          TIMESTAMPTZ NULL,
  deleted_by          INTEGER     NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE RESTRICT
);

-- ── cp_feedback_replies ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cp_feedback_replies (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     UUID        NOT NULL
    REFERENCES organizations(id)    ON UPDATE CASCADE ON DELETE RESTRICT,
  -- The tagged feedback. This is what routes a reply back to the right lead and
  -- the right Sales Manager.
  feedback_id         UUID        NOT NULL
    REFERENCES cp_feedback(id)      ON UPDATE CASCADE ON DELETE CASCADE,
  -- Optional: the specific earlier reply that was swiped/tagged. Must be in the
  -- same thread (trigger below).
  quoted_reply_id     UUID        NULL
    REFERENCES cp_feedback_replies(id) ON UPDATE CASCADE ON DELETE SET NULL,
  author_user_id      INTEGER     NOT NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE RESTRICT,
  author_role         TEXT        NOT NULL,
  comment             TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at           TIMESTAMPTZ NULL,
  deleted_at          TIMESTAMPTZ NULL,
  deleted_by          INTEGER     NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE RESTRICT
);

-- ── cp_feedback_reactions ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cp_feedback_reactions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id     UUID        NOT NULL
    REFERENCES organizations(id)    ON UPDATE CASCADE ON DELETE RESTRICT,
  feedback_id         UUID        NULL
    REFERENCES cp_feedback(id)      ON UPDATE CASCADE ON DELETE CASCADE,
  reply_id            UUID        NULL
    REFERENCES cp_feedback_replies(id) ON UPDATE CASCADE ON DELETE CASCADE,
  user_id             INTEGER     NOT NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE CASCADE,
  reaction            TEXT        NOT NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ── cp_feedback_reads ───────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS cp_feedback_reads (
  user_id             INTEGER     NOT NULL
    REFERENCES users(id)            ON UPDATE CASCADE ON DELETE CASCADE,
  feedback_id         UUID        NOT NULL
    REFERENCES cp_feedback(id)      ON UPDATE CASCADE ON DELETE CASCADE,
  organization_id     UUID        NOT NULL
    REFERENCES organizations(id)    ON UPDATE CASCADE ON DELETE RESTRICT,
  last_read_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, feedback_id)
);

-- ── CHECK constraints (separate so a re-run converges) ──────────────────────
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cp_feedback_comment_length_check') THEN
    ALTER TABLE cp_feedback ADD CONSTRAINT cp_feedback_comment_length_check
      CHECK (char_length(btrim(comment)) BETWEEN 1 AND 2000);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cp_feedback_replies_comment_length_check') THEN
    ALTER TABLE cp_feedback_replies ADD CONSTRAINT cp_feedback_replies_comment_length_check
      CHECK (char_length(btrim(comment)) BETWEEN 1 AND 2000);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cp_feedback_reactions_reaction_check') THEN
    ALTER TABLE cp_feedback_reactions ADD CONSTRAINT cp_feedback_reactions_reaction_check
      CHECK (reaction IN ('up', 'down'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cp_feedback_reactions_one_target_check') THEN
    ALTER TABLE cp_feedback_reactions ADD CONSTRAINT cp_feedback_reactions_one_target_check
      CHECK (num_nonnulls(feedback_id, reply_id) = 1);
  END IF;
END $$;

-- ── Integrity triggers ──────────────────────────────────────────────────────
-- The API validates all of this first; the triggers are the backstop that holds
-- even for a hand-written INSERT.

-- Feedback: lead, CP and feedback in one organization, and the lead linked to
-- that CP at the moment of writing.
CREATE OR REPLACE FUNCTION cp_feedback_validate_insert() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM walkin_enquiries w
      JOIN channel_partners cp ON cp.id = w.channel_partner_id
     WHERE w.id = NEW.lead_id
       AND w.organization_id    = NEW.organization_id
       AND cp.organization_id   = NEW.organization_id
       AND w.channel_partner_id = NEW.channel_partner_id
  ) THEN
    RAISE EXCEPTION 'cp_feedback: lead % is not linked to CP % in organization %',
      NEW.lead_id, NEW.channel_partner_id, NEW.organization_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_validate_insert ON cp_feedback;
CREATE TRIGGER trg_cp_feedback_validate_insert
  BEFORE INSERT ON cp_feedback
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_validate_insert();

-- Feedback and replies: the links and the author never change after insert.
-- Edits touch comment/edited_at; deletes touch deleted_at/deleted_by.
CREATE OR REPLACE FUNCTION cp_feedback_guard_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.author_user_id IS DISTINCT FROM OLD.author_user_id
     OR NEW.author_role    IS DISTINCT FROM OLD.author_role
     OR NEW.created_at     IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION '%: organization, author and created_at are immutable', TG_TABLE_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_TABLE_NAME = 'cp_feedback' THEN
    IF NEW.lead_id IS DISTINCT FROM OLD.lead_id
       OR NEW.channel_partner_id IS DISTINCT FROM OLD.channel_partner_id THEN
      RAISE EXCEPTION 'cp_feedback: lead and CP are immutable' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF NEW.feedback_id IS DISTINCT FROM OLD.feedback_id THEN
      RAISE EXCEPTION 'cp_feedback_replies: feedback_id is immutable' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_guard_immutable ON cp_feedback;
CREATE TRIGGER trg_cp_feedback_guard_immutable
  BEFORE UPDATE ON cp_feedback
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_guard_immutable();

DROP TRIGGER IF EXISTS trg_cp_feedback_replies_guard_immutable ON cp_feedback_replies;
CREATE TRIGGER trg_cp_feedback_replies_guard_immutable
  BEFORE UPDATE ON cp_feedback_replies
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_guard_immutable();

-- Replies: same organization as the feedback; a quoted reply must be in the
-- same thread.
CREATE OR REPLACE FUNCTION cp_feedback_replies_validate_insert() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM cp_feedback f
     WHERE f.id = NEW.feedback_id AND f.organization_id = NEW.organization_id
  ) THEN
    RAISE EXCEPTION 'cp_feedback_replies: feedback % not in organization %',
      NEW.feedback_id, NEW.organization_id USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.quoted_reply_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM cp_feedback_replies r
     WHERE r.id = NEW.quoted_reply_id AND r.feedback_id = NEW.feedback_id
  ) THEN
    RAISE EXCEPTION 'cp_feedback_replies: quoted reply % is not in thread %',
      NEW.quoted_reply_id, NEW.feedback_id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_replies_validate_insert ON cp_feedback_replies;
CREATE TRIGGER trg_cp_feedback_replies_validate_insert
  BEFORE INSERT ON cp_feedback_replies
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_replies_validate_insert();

-- Reactions and read markers: the target belongs to the same organization.
CREATE OR REPLACE FUNCTION cp_feedback_child_validate_org() RETURNS trigger AS $$
DECLARE target_org UUID;
BEGIN
  -- Nested IF, not `AND`: PL/pgSQL does not short-circuit, and NEW.reply_id does
  -- not exist on cp_feedback_reads.
  IF TG_TABLE_NAME = 'cp_feedback_reactions' THEN
    IF NEW.reply_id IS NOT NULL THEN
      SELECT organization_id INTO target_org FROM cp_feedback_replies WHERE id = NEW.reply_id;
    ELSE
      SELECT organization_id INTO target_org FROM cp_feedback WHERE id = NEW.feedback_id;
    END IF;
  ELSE
    SELECT organization_id INTO target_org FROM cp_feedback WHERE id = NEW.feedback_id;
  END IF;
  IF target_org IS NULL OR target_org <> NEW.organization_id THEN
    RAISE EXCEPTION '%: target is not in organization %', TG_TABLE_NAME, NEW.organization_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cp_feedback_reactions_validate_org ON cp_feedback_reactions;
CREATE TRIGGER trg_cp_feedback_reactions_validate_org
  BEFORE INSERT OR UPDATE ON cp_feedback_reactions
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_child_validate_org();

DROP TRIGGER IF EXISTS trg_cp_feedback_reads_validate_org ON cp_feedback_reads;
CREATE TRIGGER trg_cp_feedback_reads_validate_org
  BEFORE INSERT OR UPDATE ON cp_feedback_reads
  FOR EACH ROW EXECUTE FUNCTION cp_feedback_child_validate_org();

-- ── Indexes ─────────────────────────────────────────────────────────────────
-- Sourcing Manager's Feedback tab: one CP, newest first, keyset-paginated.
CREATE INDEX IF NOT EXISTS idx_cp_feedback_org_cp_created
  ON cp_feedback (organization_id, channel_partner_id, created_at DESC, id DESC);

-- The lead's CP Feedback panel.
CREATE INDEX IF NOT EXISTS idx_cp_feedback_org_lead_created
  ON cp_feedback (organization_id, lead_id, created_at DESC, id DESC);

-- A thread's replies in order.
CREATE INDEX IF NOT EXISTS idx_cp_feedback_replies_feedback_created
  ON cp_feedback_replies (feedback_id, created_at);

-- One reaction per user per message; also serves the "my reaction" lookup.
CREATE UNIQUE INDEX IF NOT EXISTS uq_cp_feedback_reactions_user_feedback
  ON cp_feedback_reactions (user_id, feedback_id) WHERE feedback_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cp_feedback_reactions_user_reply
  ON cp_feedback_reactions (user_id, reply_id) WHERE reply_id IS NOT NULL;

-- Reaction counts per message.
CREATE INDEX IF NOT EXISTS idx_cp_feedback_reactions_feedback
  ON cp_feedback_reactions (feedback_id) WHERE feedback_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cp_feedback_reactions_reply
  ON cp_feedback_reactions (reply_id) WHERE reply_id IS NOT NULL;

COMMIT;

-- ── ROLLBACK (manual, only if nothing depends on the data) ──────────────────
-- BEGIN;
-- DROP TABLE IF EXISTS cp_feedback_reads;
-- DROP TABLE IF EXISTS cp_feedback_reactions;
-- DROP TABLE IF EXISTS cp_feedback_replies;
-- DROP TABLE IF EXISTS cp_feedback;
-- DROP FUNCTION IF EXISTS cp_feedback_validate_insert();
-- DROP FUNCTION IF EXISTS cp_feedback_guard_immutable();
-- DROP FUNCTION IF EXISTS cp_feedback_replies_validate_insert();
-- DROP FUNCTION IF EXISTS cp_feedback_child_validate_org();
-- COMMIT;
