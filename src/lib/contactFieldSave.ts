// lib/contactFieldSave.ts
// Shared utility called by every InlineContactField onSave handler across all CRM panels.

export interface ContactFieldSaveResult {
  success: boolean;
  data?: any;
  message?: string;
}

/** Save a single contact field for a walkin_enquiries lead. */
export async function contactFieldSave(
  leadId: number | string,
  field: "email" | "phone" | "alt_phone" | "location",
  value: string,
): Promise<ContactFieldSaveResult> {
  try {
    const res = await fetch(`/api/walkin_enquiries/${leadId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ [field]: value || null }),
    });

    const json = await res.json().catch(() => ({}));

    if (!res.ok || json.success === false) {
      const msg = json.message || json.error || `HTTP ${res.status}: Update failed`;
      return { success: false, message: msg };
    }

    const updatedRecord = json.data ?? json.lead ?? null;
    return { success: true, data: updatedRecord };
  } catch (err: any) {
    return {
      success: false,
      message: err?.message || "Network error. Please try again.",
    };
  }
}
