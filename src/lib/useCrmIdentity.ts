"use client";

// lib/useCrmIdentity.ts — who is signed in, for the realtime hooks.
//
// ONE canonical key: login writes the signed-in user to localStorage under
// "crm_user" (app/page.tsx) and clearCrmSession() removes it (lib/authSession.ts).
// Six hooks used to read "crmUser", a key nothing ever wrote, so they never got an
// organization or user id and never connected. They all read it here now.
//
// This is identity for choosing a channel NAME only. It is not authorization:
// the realtime token is minted by the server from the validated session cookie
// (/api/auth/realtime-token), and the hooks refuse to subscribe when the server's
// identity differs from what storage claims. Editing localStorage therefore
// cannot move a browser onto another user's channel.

import { useEffect, useState } from "react";

export interface CrmIdentity {
  org: string | null;
  userId: number | null;
  role: string;
  name: string;
}

export const NO_IDENTITY: CrmIdentity = { org: null, userId: null, role: "", name: "" };

/** Read the stored identity. Missing, unparsable or id-less storage means "nobody". */
export function readCrmIdentity(): CrmIdentity {
  if (typeof window === "undefined") return NO_IDENTITY;
  try {
    const raw = localStorage.getItem("crm_user");
    if (!raw) return NO_IDENTITY;
    const u = JSON.parse(raw);
    const rawId = u?._id ?? u?.id;
    const id = rawId != null && rawId !== "" ? Number(rawId) : NaN;
    return {
      org: typeof u?.org === "string" && u.org ? u.org : null,
      userId: Number.isInteger(id) && id > 0 ? id : null,
      role: String(u?.role ?? ""),
      name: String(u?.name ?? u?.email ?? ""),
    };
  } catch {
    return NO_IDENTITY;
  }
}

const same = (a: CrmIdentity, b: CrmIdentity) =>
  a.org === b.org && a.userId === b.userId && a.role === b.role && a.name === b.name;

/**
 * The signed-in identity, kept current. It is re-read when the user logs out
 * (clearCrmSession fires "attendance-reset", and logout is a soft navigation that
 * does not remount root-layout providers), when another tab changes storage, and
 * when this tab regains focus. Going to "nobody" tears the subscription down,
 * because the realtime hooks do nothing without an organization and user id.
 */
export function useCrmIdentity(): CrmIdentity {
  const [identity, setIdentity] = useState<CrmIdentity>(readCrmIdentity);

  useEffect(() => {
    const refresh = () => setIdentity((prev) => {
      const next = readCrmIdentity();
      return same(prev, next) ? prev : next;
    });
    refresh();
    window.addEventListener("attendance-reset", refresh);
    window.addEventListener("storage", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.removeEventListener("attendance-reset", refresh);
      window.removeEventListener("storage", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, []);

  return identity;
}
