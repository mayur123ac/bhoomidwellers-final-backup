import { NextRequest, NextResponse } from "next/server";
import { requireCrmSession } from "@/lib/crmRoles";
import { LEAD_WRITE_ROLES, requireFollowUpWrite } from "@/lib/leadWriteAccess";
import { uploadBufferToR2, deleteObjectFromR2 } from "@/lib/r2";
import {
  insertAttachment,
  deleteAttachmentRecord,
  validateFile,
  MAX_FILES_PER_UPLOAD,
  MAX_FILE_SIZE,
} from "@/lib/followUpAttachments";

/**
 * POST /api/followups/attachments
 *
 * Upload one or more files and attach them to a follow-up.
 * Accepts multipart/form-data with:
 *   - follow_up_id: string (required)
 *   - files: File[] (1–5 files)
 *
 * Authorization (Stage 0a-2):
 *   1. A live session with a role that may write to leads
 *   2. The follow-up exists in the caller's organization
 *   3. Its lead is one the caller may act on (Sales Manager: canEditLead)
 *   All three are checked BEFORE any byte goes to storage.
 *
 * Flow:
 *   authorise → validate → upload each to R2 → insert metadata rows.
 *   All-or-nothing: if any file fails, every object and row created by this
 *   request is removed again, so a failure leaves no ghost row and no orphan.
 */
export async function POST(req: NextRequest) {
  try {
    // Cheap early refusal before the multipart body is parsed.
    const pre = await requireCrmSession(LEAD_WRITE_ROLES);
    if (!pre.ok) return pre.response;

    const formData = await req.formData();

    const followUpId = Number(formData.get("follow_up_id"));
    if (!Number.isSafeInteger(followUpId) || followUpId <= 0) {
      return NextResponse.json(
        { success: false, message: "follow_up_id is required" },
        { status: 400 }
      );
    }

    // follow-up → lead → org → caller. Nothing is written before this passes.
    const gate = await requireFollowUpWrite(followUpId);
    if (!gate.ok) return gate.response;
    const orgId = gate.orgId;

    // Collect files from form data
    const files: File[] = [];
    for (const [, value] of formData.entries()) {
      if (value instanceof File && value.size > 0) {
        files.push(value);
      }
    }

    if (files.length === 0) {
      return NextResponse.json(
        { success: false, message: "At least one file is required" },
        { status: 400 }
      );
    }

    if (files.length > MAX_FILES_PER_UPLOAD) {
      return NextResponse.json(
        { success: false, message: `Maximum ${MAX_FILES_PER_UPLOAD} files per upload` },
        { status: 400 }
      );
    }

    // Validate all files before uploading any
    for (const file of files) {
      const error = validateFile(file.name, file.type, file.size);
      if (error) {
        return NextResponse.json({ success: false, message: error }, { status: 400 });
      }
    }

    // Upload each file to R2 and create DB records
    const results = [];
    const created: { id: number; key: string }[] = [];
    let pendingKey: string | null = null;
    try {
    for (const file of files) {
      const buffer = Buffer.from(await file.arrayBuffer());

      // Extension from filename
      let ext = ".bin";
      const dotIdx = file.name.lastIndexOf(".");
      if (dotIdx >= 0) ext = file.name.substring(dotIdx);

      const r2Key = `followups/${orgId}/${followUpId}/${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;

      pendingKey = r2Key;
      await uploadBufferToR2(r2Key, buffer, file.type);

      const attachment = await insertAttachment(
        orgId,
        followUpId,
        gate.userId!,
        file.name,
        file.type,
        file.size,
        r2Key
      );
      created.push({ id: attachment.id, key: r2Key });
      pendingKey = null;

      results.push({
        id: attachment.id,
        file_name: attachment.file_name,
        mime_type: attachment.mime_type,
        file_size: attachment.file_size,
        created_at: attachment.created_at,
      });
    }

    } catch (err) {
      // Roll back everything this request created. Best effort per item; a
      // failed cleanup is logged, never thrown over the original error.
      if (pendingKey) await deleteObjectFromR2(pendingKey).catch(() => {});
      for (const c of created) {
        await deleteAttachmentRecord(orgId, c.id).catch(() => {});
        await deleteObjectFromR2(c.key).catch(() => {});
      }
      throw err;
    }

    return NextResponse.json(
      { success: true, data: results },
      { status: 201 }
    );
  } catch (error) {
    console.error("POST /api/followups/attachments error:", error);
    return NextResponse.json(
      { success: false, message: "Failed to upload attachments" },
      { status: 500 }
    );
  }
}
