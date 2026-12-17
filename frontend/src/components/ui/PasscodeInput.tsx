"use client";

import { useEffect, useRef, type ClipboardEvent, type KeyboardEvent } from "react";
import { cn } from "@/lib/cn";

interface Props {
  length: number;
  value: string;
  onChange: (value: string) => void;
  onComplete?: (value: string) => void;
  label: string;
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
  masked?: boolean;
  describedBy?: string;
  size?: "md" | "lg";
}

/** N single-digit boxes: auto-advance, paste, backspace, arrow keys, numeric keypad on mobile. */
export function PasscodeInput({
  length,
  value,
  onChange,
  onComplete,
  label,
  disabled,
  invalid,
  autoFocus,
  masked,
  describedBy,
  size = "lg",
}: Props) {
  const refs = useRef<(HTMLInputElement | null)[]>([]);
  const digits = Array.from({ length }, (_, i) => value[i] ?? "");

  const focus = (i: number) => refs.current[Math.max(0, Math.min(length - 1, i))]?.focus();

  // A disabled input drops focus (e.g. while a wrong passcode is checked, or during a lockout).
  // When the boxes come back, put the caret in the first empty box so the user can type again.
  const wasDisabled = useRef(disabled);
  useEffect(() => {
    if (wasDisabled.current && !disabled) {
      refs.current[Math.min(value.length, length - 1)]?.focus();
    }
    wasDisabled.current = disabled;
  }, [disabled, value.length, length]);

  const onInput = (i: number, raw: string) => {
    let d = raw.replace(/\D/g, "");
    // Box already had a digit and the caret was beside it: keep only the newly typed one.
    if (digits[i] && d.length === 2) d = d.replace(digits[i]!, "");
    if (!d) return;
    const arr = [...digits];
    let pos = Math.min(i, value.length); // no gaps: typing past the end appends
    for (const ch of d) {
      if (pos >= length) break;
      arr[pos++] = ch;
    }
    const next = arr.join("").slice(0, length);
    onChange(next);
    if (next.length === length) onComplete?.(next);
    focus(Math.min(pos, length - 1));
  };

  const onKeyDown = (i: number, e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Backspace") {
      e.preventDefault();
      if (digits[i]) onChange(value.slice(0, i) + value.slice(i + 1));
      else if (i > 0) {
        onChange(value.slice(0, i - 1) + value.slice(i));
        focus(i - 1);
      }
    } else if (e.key === "ArrowLeft") focus(i - 1);
    else if (e.key === "ArrowRight") focus(i + 1);
  };

  const onPaste = (e: ClipboardEvent<HTMLInputElement>) => {
    const d = e.clipboardData.getData("text").replace(/\D/g, "").slice(0, length);
    if (!d) return;
    e.preventDefault();
    onChange(d);
    if (d.length === length) onComplete?.(d);
    focus(Math.min(d.length, length - 1));
  };

  return (
    <div role="group" aria-label={label} aria-describedby={describedBy} className="flex gap-2">
      {digits.map((d, i) => (
        <input
          key={i}
          ref={(el) => {
            refs.current[i] = el;
          }}
          value={d}
          onChange={(e) => onInput(i, e.target.value)}
          onKeyDown={(e) => onKeyDown(i, e)}
          onPaste={onPaste}
          onFocus={(e) => e.target.select()}
          inputMode="numeric"
          autoComplete={i === 0 ? "one-time-code" : "off"}
          pattern="[0-9]*"
          maxLength={length}
          type={masked ? "password" : "text"}
          aria-label={`Digit ${i + 1} of ${length}`}
          aria-invalid={invalid || undefined}
          disabled={disabled}
          autoFocus={autoFocus && i === 0}
          className={cn(
            "num rounded border bg-surface text-center font-semibold text-ink transition-colors",
            "focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/25",
            "disabled:bg-bg disabled:text-muted",
            size === "lg" ? "size-12 text-xl sm:size-13" : "size-10 text-lg",
            invalid ? "border-bad" : "border-border-strong",
          )}
        />
      ))}
    </div>
  );
}
