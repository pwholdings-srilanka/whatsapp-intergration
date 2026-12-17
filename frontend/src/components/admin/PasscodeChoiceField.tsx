"use client";

import { useId } from "react";
import { cn } from "@/lib/cn";
import { isWeakPasscode } from "@/lib/passcode";
import { PasscodeInput } from "@/components/ui/PasscodeInput";

export type Mode = "auto" | "manual";

/** Inline check for a manual passcode; null when OK. Uniqueness is checked by the server. */
export function manualPasscodeError(code: string): string | null {
  if (code.length < 6) return "Enter all 6 digits.";
  if (isWeakPasscode(code)) return "Too easy to guess. Avoid repeated or sequential digits.";
  return null;
}

export function PasscodeChoiceField({
  mode,
  onModeChange,
  passcode,
  onPasscodeChange,
  serverError,
  showErrors,
}: {
  mode: Mode;
  onModeChange: (m: Mode) => void;
  passcode: string;
  onPasscodeChange: (v: string) => void;
  serverError?: string | null;
  showErrors: boolean;
}) {
  const name = useId();
  const errId = useId();
  const inline = mode === "manual" && (showErrors || passcode.length === 6) ? manualPasscodeError(passcode) : null;
  const error = serverError ?? inline;

  const option = (value: Mode, title: string, desc: string) => (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-lg border p-3 transition-colors",
        mode === value ? "border-accent bg-accent-soft/60" : "border-border hover:bg-bg",
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={mode === value}
        onChange={() => onModeChange(value)}
        className="mt-0.5 size-4 accent-[var(--accent)]"
      />
      <span>
        <span className="block text-sm font-medium text-ink">{title}</span>
        <span className="block text-[13px] text-muted">{desc}</span>
      </span>
    </label>
  );

  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="mb-1 text-[13px] font-medium text-text-2">Login passcode</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {option("auto", "Auto-generate (recommended)", "A random 6-digit code that's hard to guess.")}
        {option("manual", "Set manually", "Choose the 6 digits yourself.")}
      </div>
      {mode === "manual" && (
        <div className="flex flex-col gap-1.5 pt-1">
          <PasscodeInput
            length={6}
            value={passcode}
            onChange={onPasscodeChange}
            label="Company passcode"
            invalid={!!error}
            describedBy={errId}
            size="md"
            autoFocus
          />
          <p id={errId} className={cn("text-[13px]", error ? "text-bad" : "text-muted")}>
            {error ?? "6 digits. No repeated or sequential digits like 111111 or 123456."}
          </p>
        </div>
      )}
    </fieldset>
  );
}
