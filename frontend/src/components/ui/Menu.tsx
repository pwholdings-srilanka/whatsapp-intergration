"use client";

import { Check } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/cn";

export interface MenuItem {
  label: string;
  onSelect: () => void;
  icon?: ReactNode;
  danger?: boolean;
  /** A second, smaller line under the label. */
  description?: string;
  /** One of a set of choices (e.g. organizations): shown with a check when true. */
  checked?: boolean;
  /** A line above this item, to start a new group. */
  divider?: boolean;
  /** React key when labels may repeat. */
  key?: string;
}

/** Button + dropdown. Closes on outside click / Esc; arrow keys move between items. */
export function Menu({
  trigger,
  items,
  align = "right",
  label,
  className,
}: {
  trigger: (props: { onClick: () => void; "aria-expanded": boolean; "aria-haspopup": "menu"; "aria-controls": string }) => ReactNode;
  items: MenuItem[];
  align?: "left" | "right";
  /** Accessible name of the menu. */
  label?: string;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    list.current?.querySelector<HTMLButtonElement>("button")?.focus();
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  return (
    <div ref={root} className="relative">
      {trigger({ onClick: () => setOpen((o) => !o), "aria-expanded": open, "aria-haspopup": "menu", "aria-controls": id })}
      {open && (
        <div
          ref={list}
          id={id}
          role="menu"
          aria-label={label}
          onKeyDown={(e) => {
            const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
            const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
            if (e.key === "Escape") {
              e.stopPropagation();
              setOpen(false);
              (root.current?.querySelector("button") as HTMLButtonElement | null)?.focus();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              buttons[(i + 1) % buttons.length]?.focus();
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              buttons[(i - 1 + buttons.length) % buttons.length]?.focus();
            }
          }}
          className={cn(
            "absolute z-40 mt-1 min-w-48 rounded-lg border border-border bg-surface py-1 shadow-pop",
            align === "right" ? "right-0" : "left-0",
            className,
          )}
        >
          {items.map((item) => (
            <div key={item.key ?? item.label}>
              {item.divider && <div className="my-1 border-t border-divider" role="separator" />}
              <button
                type="button"
                role={item.checked === undefined ? "menuitem" : "menuitemradio"}
                aria-checked={item.checked}
                onClick={() => {
                  setOpen(false);
                  item.onSelect();
                }}
                className={cn(
                  "flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-bg focus:bg-bg focus:outline-none",
                  item.danger ? "text-bad" : "text-text",
                )}
              >
                {item.icon}
                <span className="min-w-0 flex-1">
                  <span className={cn("block truncate", item.checked && "font-semibold text-ink")}>{item.label}</span>
                  {item.description && <span className="block truncate text-xs text-muted">{item.description}</span>}
                </span>
                {item.checked && <Check className="size-4 shrink-0 text-accent" strokeWidth={2} aria-hidden="true" />}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
