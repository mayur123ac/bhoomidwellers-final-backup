# Security Phase 0.1 — Production Deployment Procedure

## Prerequisites

1. **Neon database**: ep-long-cloud (production)
2. **Vercel project**: connected to this repo
3. **CRON_SECRET**: set in Vercel environment variables (required for cron auth)
4. **Vercel Pro plan**: required for cron schedules (3 entries in vercel.json)

## Pre-deployment Checklist

- [ ] `failed_login_attempts` table exists with columns: `id`, `user_id`, `identifier`, `ip_address`, `user_agent`, `created_at`, `alerted_at`
- [ ] `INDEX ON failed_login_attempts (identifier, created_at)` exists
- [ ] `INDEX ON failed_login_attempts (ip_address, created_at)` exists
- [ ] `CRON_SECRET` env var is set in Vercel project settings
- [ ] `ATTENDANCE_CRON_TOKEN` env var is set (if using dedicated attendance cron token)

## SQL: Create failed_login_attempts (if not exists)

```sql
CREATE TABLE IF NOT EXISTS failed_login_attempts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER REFERENCES users(id),
  identifier VARCHAR(255) NOT NULL,
  ip_address VARCHAR(64),
  user_agent TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  alerted_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_fla_identifier_created
  ON failed_login_attempts (identifier, created_at);

CREATE INDEX IF NOT EXISTS idx_fla_ip_created
  ON failed_login_attempts (ip_address, created_at)
  WHERE ip_address IS NOT NULL;
```

## Deployment Steps

### 1. Database preparation (run on ep-long-cloud)

```sql
-- Verify table exists
SELECT COUNT(*) FROM information_schema.tables
WHERE table_name = 'failed_login_attempts';

-- If 0, create it (SQL above)

-- Verify indexes
SELECT indexname FROM pg_indexes
WHERE tablename = 'failed_login_attempts';
```

### 2. Deploy to Vercel

Standard deployment via git push or Vercel CLI. No build changes required.

The following files changed in Phase 0.1 through 0.1.5:

| File | Change |
|------|--------|
| `src/lib/loginSecurity.ts` | Rate limiting: CTE → transaction + advisory lock |
| `src/lib/csrf.ts` | Centralized CSRF Origin validation |
| `src/lib/passwords.ts` | Added `isLegacySaltHash()` utility |
| `src/middleware.ts` | CSRF check wired for all `/api/*` routes |
| `src/app/api/auth/login/route.ts` | Admin override removed, rate limit before verify, rehash |
| `src/app/api/settings/api-keys/[id]/route.ts` | IDOR fix (org_id in WHERE) |
| `src/app/api/settings/employees/accept-invite/route.ts` | Canonical hashPassword |
| `src/app/api/platform/password-audit/route.ts` | Batch rehash endpoint |
| `src/app/api/platform/account/password/route.ts` | Cache invalidation on password change |
| `src/app/api/attendance/auto-complete/route.ts` | GET=cron-only, POST=all auth |
| `src/app/api/reminders/process/route.ts` | GET rejects session (405) |
| `src/lib/serverAuth.ts` | requireRole delegates to requireRoles |
| `src/app/api/settings/employees/route.ts` | Session revocation on DELETE, deactivation, role/password change |
| `src/app/api/attendance/force-logout/route.ts` | `sessions_revoked_at` stamp + cache invalidation (was SSE-only) |

### 3. Post-deployment verification

```bash
# 1. Login still works
curl -X POST https://app.example.com/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"test@example.com","password":"..."}'

# 2. Cron endpoints respond
curl https://app.example.com/api/reminders/process \
  -H 'Authorization: Bearer <CRON_SECRET>'

curl 'https://app.example.com/api/attendance/auto-complete?mode=scheduled' \
  -H 'Authorization: Bearer <CRON_SECRET>'

# 3. CSRF blocks cross-origin POST
curl -X POST https://app.example.com/api/settings/api-keys \
  -H 'Origin: https://evil.com' \
  -H 'Cookie: crm_session=...' \
  -H 'Content-Type: application/json'
# Expected: 403 CSRF_REJECTED

# 4. Password audit (super admin only)
curl https://app.example.com/api/platform/password-audit \
  -H 'Cookie: crm_session=<super_admin_cookie>'
# Returns: { success: true, data: { total, scrypt, plaintext, null, unknown } }

# 5. Batch rehash (if plaintext > 0)
curl -X POST https://app.example.com/api/platform/password-audit \
  -H 'Cookie: crm_session=<super_admin_cookie>'
# Repeat while hasMore: true
```

### 4. Batch password migration

After deployment, a super admin should trigger the password migration:

1. GET `/api/platform/password-audit` — check how many plaintext rows exist
2. POST `/api/platform/password-audit` — rehash up to 50 rows
3. Repeat POST until `hasMore: false`
4. Rows classified as "unknown" (legacy salt:hash format) require manual password resets

## Rollback

Revert to previous deployment in Vercel. No database rollback needed — all changes are backward-compatible:

- The `failed_login_attempts` table is additive (no schema changes)
- Password hashes are verified alongside plaintext (dual-format support)
- CSRF check is in middleware (reverting removes it cleanly)
- Advisory lock is a no-op if the table/function doesn't exist (fails open)

### 5. Post-deployment verification — session revocation (Phase 0.1.5)

```
# 1. Deactivate an employee via UI → they should be kicked out immediately
#    (not after 15s or 7-day cookie expiry)

# 2. Force-logout an employee → verify sessions_revoked_at is set:
SELECT id, sessions_revoked_at FROM users WHERE id = <target_user_id>;
-- Must be non-NULL after force-logout

# 3. Change an employee's role → old session must be refused:
--  Admin demotes user from admin to sales_manager
--  User's next API call should return 401 SESSION_REVOKED
```

## Known Remaining Risks

1. **Plaintext passwords**: remain until batch migration runs (Item 4 above)
2. **Unknown format (salt:hash)**: ~2 rows; users must reset password manually
3. **15s cross-instance revocation window**: on Vercel serverless, warm function instances may serve requests using a cached revocation check for up to 15s after another instance processes the revocation. No cross-instance cache invalidation mechanism exists. SSE pushes provide immediate client-side eviction for browsers, but are a courtesy, not a server-side control.
4. **Advisory lock overhead**: ~1ms per login attempt for the lock acquisition
5. **Edge middleware**: CSRF `validateOrigin` must stay Edge-compatible (no Node APIs)
6. **Employee route hashPassword**: `settings/employees/route.ts` still uses a local `hashPassword()` that produces `salt:hash` format (the "unknown" format). New employee passwords and admin-set passwords are created in this legacy format. The login route's opportunistic rehash upgrades them to `scrypt$` on next successful login.
7. **Permissions check bug**: `/api/settings/self-password-change/request-otp` queries `users.permissions` which does not exist — `can_change_password` always defaults to `true`. Not a revocation issue; the permission architecture is correct (live DB reads), but the consumer reads from the wrong source.
