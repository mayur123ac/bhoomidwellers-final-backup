// lib/csrf.ts — Origin-based CSRF protection for cookie-authenticated API routes.
//
// SameSite=Lax cookies are already immune to cross-origin POST via <form> from
// a different site in modern browsers — but "modern" is doing the heavy lifting:
// SameSite enforcement has known gaps (old browsers, some WebView contexts,
// same-site-but-different-origin scenarios). An explicit Origin check is the
// belt to SameSite's braces.
//
// The check compares the request Origin (or Referer) header against a
// server-configured trusted-origin allowlist. It does NOT use a synchronizer
// token because:
//   1. The app uses stateless sessions (signed cookies), so there is no
//      server-side state to anchor a token to.
//   2. All mutations are JSON API calls from fetch(), not <form> submissions.
//      Browsers enforce CORS preflight on cross-origin JSON POSTs, which is
//      itself a CSRF defence. The Origin check catches the remaining edge cases.
//
// Integration: called from Next.js middleware on /api/* routes. This is the
// only place in the request lifecycle where both the HTTP method and cookies
// are available without a `req` parameter threaded through serverAuth.ts.
//
// Webhook and cron routes authenticate via Authorization headers or request
// signatures. When a request carries BOTH an Authorization header AND a
// session cookie, the cookie takes priority for CSRF purposes — the
// Authorization bypass only applies when no cookie is present. This prevents
// an attacker from adding a spoofed Authorization header to a cross-origin
// cookie-authenticated request.

import type { NextRequest } from "next/server";

/** Routes that authenticate exclusively via non-cookie mechanisms. */
const CSRF_EXEMPT_PATHS = new Set([
  "/api/webhooks/whatsapp",
  "/api/webhooks/bolna",
]);

/** Routes that use token auth on GET (Vercel Cron). Session-based GET is
 *  already rejected by these handlers; CSRF check applies to POST. */
const CRON_PATHS = new Set([
  "/api/reminders/process",
  "/api/attendance/auto-complete",
]);

/**
 * Build the trusted-origin allowlist from server configuration.
 * Called once per request; the set is small (3-6 entries).
 */
function buildTrustedOrigins(req: NextRequest): Set<string> {
  const trusted = new Set<string>();

  // From environment (server-configured, not client-controllable)
  if (process.env.NEXT_PUBLIC_APP_URL) {
    try { trusted.add(new URL(process.env.NEXT_PUBLIC_APP_URL).origin); } catch { /* ignore */ }
  }
  if (process.env.VERCEL_URL) {
    trusted.add(`https://${process.env.VERCEL_URL}`);
  }
  if (process.env.VERCEL_BRANCH_URL) {
    trusted.add(`https://${process.env.VERCEL_BRANCH_URL}`);
  }

  // Trust the request's own host (for Vercel preview deployments).
  // On Vercel, `host` is set by the platform and cannot be spoofed via
  // X-Forwarded-Host because Vercel overwrites it.
  const host = req.headers.get("host");
  if (host) {
    const proto = req.headers.get("x-forwarded-proto") || "https";
    trusted.add(`${proto}://${host}`);
  }

  // Development
  trusted.add("http://localhost:3000");
  trusted.add("http://localhost:3001");

  return trusted;
}

/**
 * Validate CSRF protection for a cookie-authenticated API request.
 *
 * Returns null if the request is allowed, or an error message string if it
 * should be rejected with 403.
 *
 * Protection hierarchy:
 *   1. Safe methods (GET, HEAD, OPTIONS) → allowed (never mutate).
 *   2. Exempt webhook/external paths → allowed (use their own auth).
 *   3. No crm_session cookie → allowed (not cookie-authenticated).
 *   4. Cron paths with valid CRON_SECRET Bearer token → allowed.
 *   5. Origin header matches trusted allowlist → allowed.
 *   6. No Origin, Referer header matches trusted allowlist → allowed.
 *   7. No Origin AND no Referer → REJECTED.
 *      A browser always sends Origin on unsafe cross-origin requests.
 *      Missing both means either:
 *        a) Same-origin (some browsers omit Origin on same-origin POST)
 *        b) Non-browser client (curl, Postman)
 *      Case (a) is safe. Case (b) won't have a cookie unless the caller
 *      explicitly set one, which is not a CSRF vector.
 *      HOWEVER: to be strict, we reject missing Origin+Referer when a
 *      cookie IS present, unless the request Content-Type is JSON (which
 *      triggers CORS preflight and cannot be sent cross-origin without it).
 *   8. Otherwise → REJECTED.
 */
export function validateOrigin(req: NextRequest): string | null {
  const method = req.method.toUpperCase();

  // 1. Safe methods
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;

  // 2. Exempt paths (webhook endpoints with their own auth)
  const pathname = req.nextUrl.pathname;
  if (CSRF_EXEMPT_PATHS.has(pathname)) return null;

  // 3. No session cookie → not cookie-authenticated → not CSRF-vulnerable
  const hasCookie = req.cookies.get("crm_session")?.value;
  if (!hasCookie) return null;

  // 4. Cron paths with valid CRON_SECRET — these carry no cookie in
  //    production (Vercel Cron doesn't send cookies), but if someone
  //    configures a monitoring tool that does, the token is sufficient.
  if (CRON_PATHS.has(pathname)) {
    const authHeader = req.headers.get("authorization");
    const cronSecret = process.env.CRON_SECRET;
    if (authHeader && cronSecret && authHeader === `Bearer ${cronSecret}`) {
      return null;
    }
  }

  // NOTE: We intentionally do NOT bypass on a generic Authorization header
  // when a cookie is also present. An attacker could add a fake Authorization
  // header to a cross-origin request that rides on the victim's cookie. Only
  // specific token validation (like CRON_SECRET above) is safe to bypass.

  // Build trusted origins from server config
  const trusted = buildTrustedOrigins(req);

  // 5. Check Origin header (preferred — set by all modern browsers on unsafe requests)
  const origin = req.headers.get("origin");
  if (origin) {
    if (trusted.has(origin)) return null;
    return `Origin '${origin}' is not in the trusted allowlist.`;
  }

  // 6. Fallback: Referer header
  const referer = req.headers.get("referer");
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (trusted.has(refOrigin)) return null;
    } catch { /* malformed referer */ }
    return `Referer origin is not in the trusted allowlist.`;
  }

  // 7. No Origin AND no Referer with a cookie present.
  // Allow if Content-Type is application/json — this triggers CORS preflight
  // on cross-origin requests, which is itself a CSRF defence. A cross-origin
  // <form> or <img> cannot set Content-Type: application/json.
  const contentType = req.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return null;
  }

  // For form-urlencoded and multipart (which CAN be sent cross-origin via
  // <form>), reject when Origin and Referer are both missing.
  return "Missing Origin and Referer headers on a non-JSON cookie-authenticated request.";
}

/**
 * Legacy validateOrigin for unit testing with plain objects.
 * The middleware uses the NextRequest overload above.
 */
export function validateOriginLegacy(req: {
  method: string;
  headers: { get(name: string): string | null };
  cookies?: { get(name: string): { value: string } | undefined };
  url: string;
}): string | null {
  const method = req.method.toUpperCase();
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;

  const hasCookie = req.cookies?.get("crm_session")?.value;
  if (!hasCookie) return null;

  const trusted = new Set<string>();
  if (process.env.NEXT_PUBLIC_APP_URL) {
    try { trusted.add(new URL(process.env.NEXT_PUBLIC_APP_URL).origin); } catch { /* ignore */ }
  }
  if (process.env.VERCEL_URL) {
    trusted.add(`https://${process.env.VERCEL_URL}`);
  }
  if (process.env.VERCEL_BRANCH_URL) {
    trusted.add(`https://${process.env.VERCEL_BRANCH_URL}`);
  }
  const host = req.headers.get("host");
  if (host) {
    const proto = req.headers.get("x-forwarded-proto") || "https";
    trusted.add(`${proto}://${host}`);
  }
  trusted.add("http://localhost:3000");
  trusted.add("http://localhost:3001");

  const origin = req.headers.get("origin");
  if (origin) {
    if (trusted.has(origin)) return null;
    return `Origin '${origin}' is not in the trusted allowlist.`;
  }

  const referer = req.headers.get("referer");
  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (trusted.has(refOrigin)) return null;
    } catch { /* malformed referer */ }
    return `Referer origin is not in the trusted allowlist.`;
  }

  const contentType = req.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return null;
  }

  return "Missing Origin and Referer headers on a non-JSON cookie-authenticated request.";
}
