"use client";

// A calendar day of the timeline: a centred date chip, then that day's messages in order.

import type { InteractionItem as Item } from "@/lib/interactions/types";
import InteractionItem from "./InteractionItem";
import type { ReplyTag } from "./InteractionComposer";

export default function InteractionGroup({ label, items, isDark, leadId, onChanged, onTag, tag }: {
  label: string; items: Item[]; isDark: boolean; leadId: number | string; onChanged?: () => void;
  onTag?: (tag: ReplyTag) => void; tag?: ReplyTag | null;
}) {
  return (
    <section aria-label={label} data-testid="interaction-group" className="min-w-0">
      <h3 className="flex justify-center py-1.5">
        <span className={`rounded-full px-3 py-0.5 text-[10.5px] font-semibold tracking-wide shadow-sm ${isDark ? "bg-[#2a2a31] text-slate-300" : "bg-white text-slate-500 border border-slate-200"}`}>{label}</span>
      </h3>
      <div className="flex flex-col gap-3.5">
        {items.map((it) => <InteractionItem key={it.id} item={it} isDark={isDark} leadId={leadId} onChanged={onChanged} onTag={onTag} tag={tag} />)}
      </div>
    </section>
  );
}
