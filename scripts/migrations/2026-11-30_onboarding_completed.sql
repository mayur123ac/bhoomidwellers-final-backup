-- Migration: Add onboarding_completed_at to users table
-- Purpose: Track whether a user has completed the interactive onboarding walkthrough
-- Safe to run multiple times (idempotent via IF NOT EXISTS pattern)

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'users'
      AND column_name = 'onboarding_completed_at'
  ) THEN
    ALTER TABLE public.users
      ADD COLUMN onboarding_completed_at TIMESTAMPTZ DEFAULT NULL;

    COMMENT ON COLUMN public.users.onboarding_completed_at IS
      'When the user completed the interactive onboarding walkthrough. NULL = not yet completed.';
  END IF;
END $$;

-- Backfill: Mark all existing users who have logged in at least once as already onboarded.
-- They should not see the walkthrough on their next login.
UPDATE public.users
   SET onboarding_completed_at = COALESCE(first_login_at, NOW())
 WHERE onboarding_completed_at IS NULL
   AND first_login_at IS NOT NULL;
