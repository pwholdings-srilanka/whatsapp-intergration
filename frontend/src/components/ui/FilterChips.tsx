"use client";

import { cn } from "@/lib/cn";

export interface Chip<T extends string> {
  value: T;
  label: string;
  count?: number;
}

export function FilterChips<T extends string>({
  chips,
  value,
  onChange,
  label,
}: {
  chips: Chip<T>[];
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap gap-2">
      {chips.map((c) => {
        const active = c.value === value;
        return (
          <button
            key={c.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(c.value)}
            className={cn(
              "inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[13px] font-medium transition-colors",
              active
                ? "border-accent bg-accent-soft text-accent"
                : "border-border bg-surface text-text-2 hover:border-border-strong hover:bg-bg",
            )}
          >
            {c.label}
            {c.count !== undefined && (
              <span className={cn("num text-xs", active ? "text-accent" : "text-muted")}>{c.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
