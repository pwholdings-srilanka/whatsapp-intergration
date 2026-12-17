"use client";

import { Bold, Braces, Italic } from "lucide-react";
import { useRef } from "react";
import { cn } from "@/lib/cn";
import { MAX_BODY, fieldsFor, type TemplateKind } from "@/lib/messageTemplate";
import { Textarea } from "@/components/ui/Field";

/**
 * Message text editor: Bold / Italic (WhatsApp *bold* _italic_), "Insert field" chips for the
 * {placeholders}, and a character count. Used in Settings → Message templates and the send window.
 */
export function MessageEditor({
  id,
  describedBy,
  invalid,
  value,
  onChange,
  rows = 9,
  kind = "invoice",
}: {
  id?: string;
  describedBy?: string;
  invalid?: boolean;
  value: string;
  onChange: (v: string) => void;
  rows?: number;
  /** Which document's fields the "Insert field" chips offer. */
  kind?: TemplateKind;
}) {
  const ref = useRef<HTMLTextAreaElement>(null);

  /** Inserts text (or wraps the selection) at the cursor and keeps the cursor after it. */
  const insert = (before: string, after = "") => {
    const el = ref.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    onChange(value.slice(0, start) + before + value.slice(start, end) + after + value.slice(end));
    requestAnimationFrame(() => {
      if (!el) return;
      el.focus();
      const caret = end + before.length + after.length;
      el.setSelectionRange(after ? start + before.length : caret, after ? end + before.length : caret);
    });
  };

  return (
    <div>
      <div className="flex flex-wrap items-center gap-1.5 rounded-t-md border border-b-0 border-border bg-bg px-2 py-1.5" role="toolbar" aria-label="Format and insert fields">
        <button type="button" onClick={() => insert("*", "*")} className="rounded p-1 text-text-2 hover:bg-divider" aria-label="Bold" title="Bold (*text*)">
          <Bold className="size-4" strokeWidth={2} aria-hidden="true" />
        </button>
        <button type="button" onClick={() => insert("_", "_")} className="rounded p-1 text-text-2 hover:bg-divider" aria-label="Italic" title="Italic (_text_)">
          <Italic className="size-4" strokeWidth={2} aria-hidden="true" />
        </button>
        <span className="mx-1 h-4 w-px bg-border-strong" aria-hidden="true" />
        <span className="mr-0.5 inline-flex items-center gap-1 text-[12px] font-medium text-muted">
          <Braces className="size-3.5" strokeWidth={1.8} aria-hidden="true" /> Insert field:
        </span>
        {fieldsFor(kind).map((p) => (
          <button
            key={p.key}
            type="button"
            onClick={() => insert(`{${p.key}}`)}
            className="rounded-full border border-border bg-surface px-2.5 py-0.5 text-[12px] text-text-2 transition-colors hover:border-accent hover:text-accent"
          >
            {p.label}
          </button>
        ))}
      </div>
      <Textarea
        ref={ref}
        id={id}
        aria-describedby={describedBy}
        invalid={invalid}
        rows={rows}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="rounded-t-none font-[inherit] leading-relaxed"
      />
      <p className={cn("num mt-1 text-right text-[12px]", value.length > MAX_BODY ? "text-bad" : "text-muted")} aria-live="polite">
        {value.length.toLocaleString("en")} / {MAX_BODY.toLocaleString("en")}
      </p>
    </div>
  );
}
