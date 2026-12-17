import type { ReactNode } from "react";
import { PatternBackground } from "./PatternBackground";

export function EmptyState({ title, description, action }: { title: string; description: string; action?: ReactNode }) {
  return (
    <div className="relative overflow-hidden rounded-card border border-border bg-[#fafafe] px-6 py-16 text-center">
      <PatternBackground opacity={0.09} />
      <div className="relative mx-auto max-w-sm">
        <h2 className="text-section font-semibold text-ink">{title}</h2>
        <p className="mt-1 text-sm text-muted">{description}</p>
        {action && <div className="mt-5 flex justify-center">{action}</div>}
      </div>
    </div>
  );
}
