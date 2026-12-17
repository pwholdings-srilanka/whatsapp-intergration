import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/cn";

export function KpiCard({
  label,
  value,
  icon: Icon,
  hint,
  tone = "accent",
  loading,
}: {
  label: string;
  value: number | string;
  icon: LucideIcon;
  hint?: string;
  tone?: "accent" | "ok" | "draft" | "info";
  loading?: boolean;
}) {
  const toneCls = {
    accent: "bg-accent-soft text-accent",
    ok: "bg-ok-bg text-ok",
    draft: "bg-draft-bg text-draft",
    info: "bg-info-bg text-info",
  }[tone];
  return (
    <div className="flex items-center gap-4 rounded-card border border-border bg-surface p-4 shadow-card sm:p-5">
      <span className={cn("hidden size-10 shrink-0 items-center justify-center rounded-lg sm:flex", toneCls)}>
        <Icon className="size-5" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <div className="min-w-0">
        <p className="text-[13px] leading-snug text-muted">{label}</p>
        {loading ? (
          <span className="mt-1 block h-7 w-12 animate-pulse rounded bg-divider" aria-label="Loading" />
        ) : (
          <p className="num text-kpi leading-tight font-semibold text-ink">{value}</p>
        )}
        {hint && <p className="text-xs text-muted">{hint}</p>}
      </div>
    </div>
  );
}
