// lib/interactions/index.ts — the unified lead interactions read API (Phase 1).
export { resolveInteractionAccess, INTERACTION_ROLES } from "./access";
export { loadTimelinePage, loadDelta, loadByIds, checkManifest, compareItems } from "./timeline";
export { digestOf, combineDigests, decodeManifest, encodeManifest, MAX_WINDOW } from "./manifest";
export { decodeCursor, encodeCursor } from "./cursor";
export * from "./types";

/** Server-side kill switch. Default OFF: only the literal string "true" turns the API on. */
export const interactionsEnabled = () => process.env.INTERACTIONS_API_ENABLED === "true";
