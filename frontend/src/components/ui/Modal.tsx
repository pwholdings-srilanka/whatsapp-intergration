"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, type ReactNode } from "react";
import { cn } from "@/lib/cn";
import { IconButton } from "./Button";

interface ModalProps {
  open: boolean;
  /** Called for Esc, the close button and backdrop clicks. Return false to keep it open. */
  onClose: () => void;
  title: string;
  description?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  size?: "sm" | "md" | "lg" | "xl";
  /** Prevent closing (e.g. while saving). */
  locked?: boolean;
}

const widths = { sm: "max-w-md", md: "max-w-xl", lg: "max-w-2xl", xl: "max-w-5xl" };

/** Native <dialog>: focus trap, Esc and inert background for free. */
export function Modal({ open, onClose, title, description, children, footer, size = "md", locked }: ModalProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descId = useId();

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-describedby={description ? descId : undefined}
      onCancel={(e) => {
        e.preventDefault();
        if (!locked) onClose();
      }}
      onClick={(e) => {
        if (e.target === ref.current && !locked) onClose();
      }}
      className={cn(
        "m-auto w-[calc(100%-2rem)] rounded-card bg-surface p-0 text-text shadow-pop backdrop:backdrop-blur-[1px]",
        widths[size],
      )}
    >
      {open && (
        <div className="flex max-h-[85vh] flex-col">
          <header className="flex items-start justify-between gap-4 border-b border-divider px-6 py-4">
            <div>
              <h2 id={titleId} className="text-section font-semibold text-ink">
                {title}
              </h2>
              {description && (
                <div id={descId} className="mt-1 text-[13px] text-muted">
                  {description}
                </div>
              )}
            </div>
            <IconButton label="Close" onClick={onClose} disabled={locked} className="-mr-2 -mt-1">
              <X className="size-4" strokeWidth={1.8} />
            </IconButton>
          </header>
          <div className="overflow-y-auto px-6 py-5">{children}</div>
          {footer && <footer className="flex justify-end gap-2 border-t border-divider bg-bg/60 px-6 py-3">{footer}</footer>}
        </div>
      )}
    </dialog>
  );
}
