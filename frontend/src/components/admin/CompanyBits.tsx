import { Check, Minus } from "lucide-react";
import { cn } from "@/lib/cn";
import type { CompanySummary } from "@/lib/types";
import { StatusBadge } from "@/components/ui/StatusBadge";

export function CompanyStatusBadge({ status }: { status: CompanySummary["status"] }) {
  return status === "active" ? <StatusBadge tone="ok">Active</StatusBadge> : <StatusBadge tone="draft">Disabled</StatusBadge>;
}

/** "Zoho ✓" / "WhatsApp —" pills. Text + icon, never colour alone. */
export function SetupPill({ label, connected, title }: { label: string; connected: boolean; title?: string }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs font-medium",
        connected ? "bg-ok-bg text-ok" : "bg-draft-bg text-muted",
      )}
      title={title ?? `${label}: ${connected ? "connected" : "not connected"}`}
    >
      {label}
      {connected ? (
        <Check className="size-3" strokeWidth={2.5} aria-label="connected" />
      ) : (
        <Minus className="size-3" strokeWidth={2.5} aria-label="not connected" />
      )}
    </span>
  );
}

export function SetupPills({ c }: { c: Pick<CompanySummary, "zohoConnectedAt" | "waConnectedAt" | "orgCount" | "orgsConnected"> }) {
  return (
    <span className="flex gap-1.5">
      <SetupPill
        label={c.orgCount > 1 ? `Zoho ${c.orgsConnected}/${c.orgCount}` : "Zoho"}
        connected={!!c.zohoConnectedAt}
        title={`Zoho Books: ${c.orgsConnected} of ${c.orgCount} organization${c.orgCount === 1 ? "" : "s"} connected`}
      />
      <SetupPill label="WhatsApp" connected={!!c.waConnectedAt} />
    </span>
  );
}
