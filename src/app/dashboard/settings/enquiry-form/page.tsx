"use client";

import { useCallback, useEffect, useState } from "react";
import { FaMapMarkerAlt } from "react-icons/fa";
import {
  Card,
  PageHeader,
  Skeleton,
  T,
  api,
  useToast,
} from "@/components/Settings/ui";

interface SiteLocation {
  id: number;
  name: string;
  display_name: string | null;
  is_default: boolean;
}

export default function EnquiryFormSettingsPage() {
  const toast = useToast();
  const [defaultLocation, setDefaultLocation] = useState<SiteLocation | null>(null);
  const [loading, setLoading] = useState(true);

  const fetchLocations = useCallback(async () => {
    try {
      const res = await api<{ locations: SiteLocation[] }>("/api/settings/site-locations");
      const def = res.locations.find((l) => l.is_default) ?? res.locations[0] ?? null;
      setDefaultLocation(def);
    } catch (err: any) {
      toast("error", err.message || "Failed to load site location.");
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    fetchLocations();
  }, [fetchLocations]);

  return (
    <>
      <PageHeader
        title="Enquiry Form"
        subtitle="Site location is automatically set to your organization name."
      />

      <Card
        title="Site Location"
        description="Your organization name is used as the site location for all enquiries. This is set automatically and cannot be changed manually."
      >
        {loading ? (
          <Skeleton rows={1} />
        ) : defaultLocation ? (
          <div
            className="flex items-center gap-3 rounded-xl border px-4 py-3"
            style={{ borderColor: T.border, background: T.surface }}
          >
            <FaMapMarkerAlt className="flex-shrink-0 text-sm" style={{ color: T.teal }} />
            <div className="flex-1 min-w-0">
              <span className="text-sm font-medium" style={{ color: T.text }}>
                {defaultLocation.name}
              </span>
              <span
                className="ml-2 rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider"
                style={{ borderColor: T.teal, color: T.teal, background: T.accentSoft }}
              >
                Auto
              </span>
            </div>
          </div>
        ) : (
          <p className="crm-caption" style={{ color: T.muted }}>No location configured yet.</p>
        )}
      </Card>
    </>
  );
}
