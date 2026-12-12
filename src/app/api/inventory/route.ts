// app/api/inventory/route.ts
// Inventory Management — list (filters + pagination) and manual single create.
// Tables (inventory_units, inventory_unit_history) are created manually in pgAdmin
// (see /inventory_schema.sql); this route assumes they already exist.
import { NextRequest, NextResponse } from "next/server";
import { query, transaction } from "@/lib/db";
import { getOrganizationId } from "@/lib/tenantContext";
import { requireSession, requireRoles } from "@/lib/serverAuth";
import { resolveHierarchy } from "@/lib/inventoryHierarchy";

export const dynamic = "force-dynamic";

// Add / delete / bulk-generate are Admin / Sales Manager only (spec §5 RBAC).
// View + filter stay open to all roles, so GET is not gated.
function isInventoryManager(role: string) {
  const clean = (role || "").trim().toLowerCase();
  return ["admin", "sales manager", "sales_manager"].includes(clean);
}

const cleanNum = (v: any) => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[₹,\s]/g, ""));
  return isNaN(n) ? null : n;
};

// Statuses a human may set at creation time. booked/registered are sync-only;
// on_hold is driven by the hold flow (needs an expiry); cancelled comes from a
// booking cancellation.
const MANUAL_CREATE_STATUSES = ["available", "blocked", "refuge_area", "unfinished"];
const STANDARD_UNIT_TYPES = ["1 RK", "1BHK", "1.5BHK", "2BHK", "2.5BHK", "3BHK", "3.5BHK", "4BHK", "Penthouse", "Shop", "Office"];
const MAX_UNIT_TYPE_LEN = 50; // matches inventory_units.unit_type VARCHAR(50)
const typeKey = (v: string) => v.replace(/\s+/g, "").toLowerCase();
const SORTABLE = new Set([
  "tower", "wing", "floor", "flat_no", "status", "unit_type",
  "base_price", "carpet_area_sqft", "created_at", "updated_at",
]);

// Lazily self-heal expired holds so a stale on_hold never blocks a unit even
// without a cron job (spec §2). Cheap — touches only the expired rows.
//
// When an expired hold came from a waitlist promotion, the next waiting lead is
// auto-promoted (same logic as booking cancellation). The expired entry in the
// waitlist is also marked 'expired' so the queue position is freed.
async function revertExpiredHolds() {
  await transaction(async (client) => {
    // held_by / held_for_lead_id are cleared alongside the expiry: leaving them set
    // on a unit that is available again would show a released flat as still spoken
    // for, which is worse than the no-ownership state this replaced.
    const { rows: expired } = await client.query<{ id: number; held_by: string | null; hold_reason: string | null; organization_id: number }>(
      `UPDATE inventory_units
          SET status = 'available', hold_expires_at = NULL,
              held_by = NULL, held_for_lead_id = NULL, hold_reason = NULL,
              updated_at = NOW()
        WHERE status = 'on_hold' AND hold_expires_at IS NOT NULL
          AND hold_expires_at < NOW() AND deleted_at IS NULL
        RETURNING id, held_by, hold_reason, organization_id`,
    );
    for (const r of expired) {
      await client.query(
        `INSERT INTO inventory_unit_history (unit_id, old_status, new_status, changed_by, reason, organization_id)
         VALUES ($1, 'on_hold', 'available', 'System', $2, $3)`,
        [r.id, r.held_by ? `hold expired (was ${r.held_by}'s)` : "hold expired", r.organization_id],
      );

      // If this hold came from a waitlist promotion, mark that entry expired
      // and promote the next waiting lead.
      if (r.hold_reason && r.hold_reason.startsWith("Auto-promoted from waitlist")) {
        // Mark the promoted waitlist entry as expired
        const tableCheck = await client.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'inventory_unit_waitlist' AND column_name = 'organization_id' AND udt_name = 'uuid' LIMIT 1`,
        );
        if (tableCheck.rows.length > 0) {
          await client.query(
            `UPDATE inventory_unit_waitlist
             SET status = 'expired', updated_at = NOW()
             WHERE unit_id = $1 AND organization_id = $2 AND status = 'promoted'`,
            [r.id, r.organization_id],
          );

          // Promote the next waiting lead
          const next = await client.query(
            `SELECT w.id, w.lead_id, w.position
             FROM inventory_unit_waitlist w
             WHERE w.unit_id = $1 AND w.status = 'waiting' AND w.organization_id = $2
             ORDER BY w.position ASC, w.created_at ASC
             LIMIT 1
             FOR UPDATE SKIP LOCKED`,
            [r.id, r.organization_id],
          );
          if (next.rows.length > 0) {
            const entry = next.rows[0];
            const holdReason = `Auto-promoted from waitlist (position ${entry.position})`;
            await client.query(
              `UPDATE inventory_units
               SET status = 'on_hold',
                   held_for_lead_id = $2, held_by = 'System',
                   hold_reason = $3,
                   hold_expires_at = NOW() + INTERVAL '7 days',
                   lead_id = $2, updated_by = 'System', updated_at = NOW()
               WHERE id = $1`,
              [r.id, entry.lead_id, holdReason],
            );
            await client.query(
              `INSERT INTO inventory_unit_history (unit_id, old_status, new_status, changed_by, reason, organization_id)
               VALUES ($1, 'available', 'on_hold', 'System', $2, $3)`,
              [r.id, `Waitlist promotion: lead #${entry.lead_id} (position ${entry.position})`, r.organization_id],
            );
            await client.query(
              `UPDATE inventory_unit_waitlist SET status = 'promoted', promoted_at = NOW(), updated_at = NOW() WHERE id = $1`,
              [entry.id],
            );
          }
        }
      }
    }
  });
}

// ─── GET — list units (filters + pagination) ──────────────────────────────────
export async function GET(req: NextRequest) {
  try {
    const gate = await requireSession();
    if (!gate.ok) return gate.response;

    await revertExpiredHolds();
    const { searchParams } = new URL(req.url);

    // ── view=buildings — the building-first landing page's aggregate ──
    // Deliberately an extra MODE of this route rather than a new endpoint: it
    // reads the same inventory_units rows under the same session gate, it is just
    // grouped instead of listed. The landing page cannot use the row list — that
    // is capped at 500 units, so its counts would silently be wrong for any
    // portfolio bigger than the cap.
    //
    // Grouping is on LOWER(TRIM(project_name)), matching the unique index on
    // inventory_projects, so a legacy "Malad " and "Malad" collapse into the one
    // building card rather than showing as two. project_id is carried along for
    // routing/pricing, but the NAME stays the grouping key because it is the
    // column that is populated on every row (project_id is NULL on pre-backfill
    // stock) and the one booking sync matches on.
    // ── TENANT ──────────────────────────────────────────────────────────────
    // Resolved from the signed session, never from the request. Both branches
    // below bind it as $1, so it is the FIRST predicate of every query in this
    // handler and cannot be dropped by a later edit without the numbering
    // breaking loudly.
    //
    // Neither branch had it. `view=buildings` grouped every organization's stock
    // into one list of building cards — which is precisely what the Inventory
    // landing page renders, so every tenant's admin saw every other tenant's
    // buildings, unit counts and status breakdown. The row list below returned
    // every tenant's units with their flat numbers, areas, prices and hold owner.
    const orgId = await getOrganizationId();

    if (searchParams.get("view") === "buildings") {
      // $1 is organization_id for all four aggregates.
      const live = `FROM inventory_units WHERE deleted_at IS NULL AND organization_id = $1`;
      const statusCols = `
        COUNT(*)::int                                                  AS total,
        COUNT(*) FILTER (WHERE status = 'available')::int              AS available,
        COUNT(*) FILTER (WHERE status IN ('booked','registered'))::int AS booked,
        COUNT(*) FILTER (WHERE status = 'on_hold')::int                AS on_hold,
        COUNT(*) FILTER (WHERE status = 'blocked')::int                AS blocked`;

      const [projects, towers, types, wings] = await Promise.all([
        query(
          `SELECT LOWER(TRIM(project_name)) AS key,
                  MIN(project_name)          AS project_name,
                  MAX(project_id)            AS project_id,
                  COUNT(DISTINCT floor)::int AS floors,
                  COUNT(DISTINCT tower)::int AS tower_count,
                  ${statusCols}
             ${live}
            GROUP BY LOWER(TRIM(project_name))
            ORDER BY MIN(project_name) ASC`,
          [orgId],
        ),
        query(
          `SELECT LOWER(TRIM(project_name)) AS key,
                  tower,
                  MAX(tower_id)              AS tower_id,
                  COUNT(DISTINCT floor)::int AS floors,
                  ${statusCols}
             ${live}
            GROUP BY LOWER(TRIM(project_name)), tower
            ORDER BY tower ASC`,
          [orgId],
        ),
        query(
          `SELECT LOWER(TRIM(project_name)) AS key, tower, unit_type,
                  COUNT(*)::int AS units
             ${live}
            GROUP BY LOWER(TRIM(project_name)), tower, unit_type
            ORDER BY units DESC`,
          [orgId],
        ),
        // Wings, per tower. There is no inventory_wings table — the 2026-08-04
        // parity migration deliberately left wing as free text on the unit, because
        // live data spells one wing several ways ("B", "B wing") and the unit-level
        // unique index already keys on it. So the set of wings a tower HAS is a
        // property of its stock, discoverable only by grouping the units.
        //
        // A NULL and an empty wing are the same thing (the unique index collapses
        // them with COALESCE), so they fold into one "" row here rather than
        // offering the user two indistinguishable blank options.
        query(
          `SELECT LOWER(TRIM(project_name)) AS key, tower,
                  COALESCE(NULLIF(TRIM(wing), ''), '') AS wing,
                  COUNT(DISTINCT floor)::int AS floors,
                  ${statusCols}
             ${live}
            GROUP BY LOWER(TRIM(project_name)), tower, COALESCE(NULLIF(TRIM(wing), ''), '')
            ORDER BY wing ASC`,
          [orgId],
        ),
      ]);

      const data = (projects as any[]).map((p) => ({
        ...p,
        towers: (towers as any[]).filter((r) => r.key === p.key),
        unit_types: (types as any[]).filter((r) => r.key === p.key),
        wings: (wings as any[]).filter((r) => r.key === p.key),
      }));

      return NextResponse.json({ success: true, data, total: data.length }, { status: 200 });
    }

    if (searchParams.get("view") === "unit_types") {
      const rows = await query(
        `SELECT MIN(REGEXP_REPLACE(TRIM(unit_type), '\\s+', ' ', 'g')) AS unit_type
           FROM inventory_units
          WHERE deleted_at IS NULL AND organization_id = $1
            AND TRIM(COALESCE(unit_type, '')) <> ''
          GROUP BY LOWER(REGEXP_REPLACE(unit_type, '\\s+', '', 'g'))
          ORDER BY 1`,
        [orgId],
      );
      return NextResponse.json({ success: true, data: rows }, { status: 200 });
    }

    const vals: any[] = [];
    const push = (v: any) => { vals.push(v); return `$${vals.length}`; };
    // Tenant first, before any caller-supplied filter, so it is $1 and applies to
    // the COUNT and the paginated row read alike. Without it this endpoint served
    // every organization's flat numbers, carpet areas, prices and hold owners to
    // any signed-in user, and `total` counted the whole platform's stock.
    const where: string[] = ["deleted_at IS NULL", `organization_id = ${push(orgId)}`];

    // project_name is matched case/space-insensitively, the same way the building
    // aggregate (view=buildings) and inventory_projects' unique index group it.
    // An exact match would drop a legacy "Malad " row from the very building card
    // whose counts already include it.
    const projectName = searchParams.get("project_name");
    if (projectName) where.push(`LOWER(TRIM(project_name)) = LOWER(TRIM(${push(projectName)}))`);

    for (const [param, col] of [
      ["tower", "tower"],
      ["status", "status"],
    ] as const) {
      const v = searchParams.get(param);
      if (v) where.push(`${col} = ${push(v)}`);
    }

    const customLabel = searchParams.get("custom_status_label");
    if (customLabel) where.push(`custom_status_label = ${push(customLabel)}`);

    // Wing is the one filter where "present but empty" is a real question —
    const unitTypeParam = searchParams.get("unit_type");
    if (unitTypeParam && unitTypeParam.trim()) {
      where.push(`LOWER(REGEXP_REPLACE(unit_type, '\\s+', '', 'g')) = ${push(typeKey(unitTypeParam))}`);
    }
    // "show me the units that have no wing" — and it is distinct from omitting
    // the parameter, which means "any wing". NULL and '' are the same absence
    // here, matching COALESCE(wing,'') in the unique index.
    const wing = searchParams.get("wing");
    if (wing !== null) {
      if (wing.trim() === "") where.push(`COALESCE(NULLIF(TRIM(wing), ''), '') = ''`);
      else where.push(`wing = ${push(wing)}`);
    }

    const floor = searchParams.get("floor");
    if (floor !== null && floor !== "") where.push(`floor = ${push(Number(floor))}`);

    const minArea = searchParams.get("min_area");
    if (minArea) where.push(`carpet_area_sqft >= ${push(Number(minArea))}`);
    const maxArea = searchParams.get("max_area");
    if (maxArea) where.push(`carpet_area_sqft <= ${push(Number(maxArea))}`);

    const search = searchParams.get("search");
    if (search) {
      const p = push(`%${search}%`);
      // apartment_name dropped from the search: it is no longer captured, so on
      // every new unit it is NULL and matching it would only ever hit legacy rows.
      where.push(`(flat_no ILIKE ${p} OR project_name ILIKE ${p})`);
    }

    const whereSql = `WHERE ${where.join(" AND ")}`;

    const sortBy = searchParams.get("sort_by") || "";
    const sortDir = (searchParams.get("sort_dir") || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
    // Emitted twice — once inside the filtered subquery, once outside it — so the
    // prefix is a parameter. `id` and `created_at` exist on the joined booking
    // tables too, so the outer copy MUST be qualified or Postgres rejects it.
    const orderBy = (p: string) => (SORTABLE.has(sortBy)
      ? `ORDER BY ${p}${sortBy} ${sortDir} NULLS LAST, ${p}id ASC`
      : `ORDER BY ${p}tower ASC, ${p}wing ASC NULLS FIRST, ${p}floor ASC, ${p}flat_no ASC`);
    const orderSql = orderBy("");

    const limit = Math.min(Number(searchParams.get("limit") ?? 100), 500);
    const offset = Math.max(0, Number(searchParams.get("offset") ?? 0));

    const countRows = await query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM inventory_units ${whereSql}`, vals,
    );
    const total = countRows[0]?.count ?? 0;

    const limP = push(limit);
    const offP = push(offset);
    // Registration and disbursement state, for the floor matrix's tile colours.
    //
    // Neither lives on the unit: registration is on booking_registration_details
    // and disbursement on booking_loan_details, both reachable only through
    // inventory_units.booking_id. Verified 1:1 per booking, so these LEFT JOINs
    // cannot multiply rows — but they are applied AFTER the filtered, paginated
    // subquery anyway, so the row count and paging stay exactly as they were.
    //
    // Read-only enrichment: a unit with no booking simply gets NULLs, which the
    // UI reads as "no registration state", not as "pending".
    //
    // booking_status joins in for the same reason: the delete guardrail in
    // lib/inventoryDelete.ts distinguishes a live booking from a cancelled one,
    // and the client mirrors that decision to choose between a lock icon and a
    // delete button. Without it the UI would lock every once-booked flat.
    const rows = await query(
      `SELECT u.*,
              ba.booking_status,
              rd.registration_status,
              rd.actual_registration_date,
              ld.disbursement_status,
              ld.actual_disbursement_date
         FROM (
           SELECT * FROM inventory_units ${whereSql} ${orderSql} LIMIT ${limP} OFFSET ${offP}
         ) u
         LEFT JOIN booking_applications        ba
                ON ba.id = u.booking_id AND ba.organization_id = u.organization_id
         LEFT JOIN booking_registration_details rd
                ON rd.booking_id = u.booking_id AND rd.organization_id = u.organization_id
         LEFT JOIN booking_loan_details        ld
                ON ld.booking_id = u.booking_id AND ld.organization_id = u.organization_id
        ${orderBy("u.")}`,
      vals,
    );

    return NextResponse.json({ success: true, data: rows, total, limit, offset }, { status: 200 });
  } catch (err: any) {
    console.error("[GET /api/inventory]", err);
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}

// ─── POST — manual single create ──────────────────────────────────────────────
export async function POST(req: NextRequest) {
  try {
    const gate = await requireRoles(["admin"]);
    if (!gate.ok) return gate.response;

    const body = await req.json();
    const { user_name, user_role } = body;

    if (!user_name || !user_role)
      return NextResponse.json({ success: false, message: "user_name and user_role are required" }, { status: 400 });
    if (!isInventoryManager(user_role))
      return NextResponse.json({ success: false, message: "Only Admin and Sales Managers can add units." }, { status: 403 });

    // apartment_name is no longer required or accepted — retired alongside the
    // booking form's copy of the field. The column stays (nullable) for history.
    for (const f of ["project_name", "tower", "unit_type", "flat_no"]) {
      if (!body[f] || !String(body[f]).trim())
        return NextResponse.json({ success: false, message: `${f.replace(/_/g, " ")} is required` }, { status: 400 });
    }
    if (body.floor === null || body.floor === undefined || body.floor === "")
      return NextResponse.json({ success: false, message: "floor is required" }, { status: 400 });
    const carpet = cleanNum(body.carpet_area_sqft);
    if (carpet === null)
      return NextResponse.json({ success: false, message: "carpet area (sqft) is required" }, { status: 400 });

    const rawType = String(body.unit_type).trim().replace(/\s+/g, " ");
    if (rawType.length > MAX_UNIT_TYPE_LEN)
      return NextResponse.json({ success: false, message: `Unit type must be ${MAX_UNIT_TYPE_LEN} characters or fewer.` }, { status: 400 });

    const status = String(body.status || "available").toLowerCase().trim();
    if (!MANUAL_CREATE_STATUSES.includes(status))
      return NextResponse.json(
        { success: false, message: `Status "${status}" cannot be set manually. Allowed: ${MANUAL_CREATE_STATUSES.join(", ")}.` },
        { status: 400 },
      );

    const wing = body.wing ? String(body.wing).trim() : null;
    const floor = Number(body.floor);
    const flatNo = String(body.flat_no).trim();
    const tower = String(body.tower).trim();
    const project = String(body.project_name).trim();

    // Friendly duplicate check (mirrors the unique index; nicer than a raw 23505).
    const dup = await query(
      `SELECT id FROM inventory_units
        WHERE project_name = $1 AND tower = $2 AND COALESCE(wing,'') = COALESCE($3,'')
          AND floor = $4 AND flat_no = $5 AND deleted_at IS NULL
        LIMIT 1`,
      [project, tower, wing, floor, flatNo],
    );
    if (dup.length)
      return NextResponse.json(
        { success: false, message: `Unit ${flatNo} already exists in ${tower}${wing ? "/" + wing : ""}, floor ${floor}.` },
        { status: 409 },
      );

    const created = await transaction(async (client) => {
      // MT-05: resolved once per transaction, on this client.
      const orgId = await getOrganizationId(client);
      // Keeps project_id / tower_id populated on every new unit. Without it the
      // unit cannot resolve a price rule and cost sheets refuse it.
      const { projectId, towerId } = await resolveHierarchy(client, project, tower, user_name);

      // Reuse an existing spelling when the value differs only by case/whitespace.
      let unitType: string = STANDARD_UNIT_TYPES.find(s => typeKey(s) === typeKey(rawType)) ?? "";
      if (!unitType) {
        const ex = await client.query(
          `SELECT REGEXP_REPLACE(TRIM(unit_type), '\\s+', ' ', 'g') AS unit_type
             FROM inventory_units
            WHERE organization_id = $1 AND deleted_at IS NULL
              AND LOWER(REGEXP_REPLACE(unit_type, '\\s+', '', 'g')) = $2
            GROUP BY 1 ORDER BY COUNT(*) DESC LIMIT 1`,
          [orgId, typeKey(rawType)],
        );
        unitType = ex.rows[0]?.unit_type ?? rawType;
      }

      const ins = await client.query(
        `INSERT INTO inventory_units (
           project_name, tower, wing, unit_type, floor, flat_no,
           carpet_area_sqft, built_up_area_sqft, rate_per_sqft, base_price, facing,
           status, source, created_by, updated_by,
           project_id, tower_id, is_corner, is_park_facing, parking_slots,
           organization_id
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'manual',$13,$13,$14,$15,$16,$17,$18,$19)
         RETURNING *`,
        [
          project, tower, wing,
          unitType, floor, flatNo,
          carpet, cleanNum(body.built_up_area_sqft), cleanNum(body.rate_per_sqft),
          cleanNum(body.base_price), body.facing ? String(body.facing).trim() : null,
          status, user_name,
          projectId, towerId,
          body.is_corner === true, body.is_park_facing === true,
          Math.max(0, Math.trunc(cleanNum(body.parking_slots) ?? 0)),
          orgId,
        ],
      );
      const unit = ins.rows[0];
      await client.query(
        `INSERT INTO inventory_unit_history (unit_id, old_status, new_status, changed_by, reason, organization_id)
         VALUES ($1, NULL, $2, $3, 'unit created (manual)',
                 (SELECT organization_id FROM inventory_units WHERE id = $1))`,
        [unit.id, status, user_name],
      );
      return unit;
    });

    return NextResponse.json({ success: true, data: created }, { status: 201 });
  } catch (err: any) {
    console.error("[POST /api/inventory]", err);
    if (err?.code === "23505")
      return NextResponse.json({ success: false, message: "A unit with these details already exists." }, { status: 409 });
    return NextResponse.json({ success: false, message: err.message }, { status: 500 });
  }
}
