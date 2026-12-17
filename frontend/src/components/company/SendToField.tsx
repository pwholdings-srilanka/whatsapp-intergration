"use client";

import { useId } from "react";
import { Input } from "@/components/ui/Field";

/** A loose check before the server's real one: 7-15 digits, written with the usual characters. */
export const looksLikePhone = (s: string) => /^\+?[\d\s\-().]+$/.test(s.trim()) && /^\d{7,15}$/.test(s.replace(/\D/g, ""));

/**
 * "Send to" for a single send: the saved number, or another number typed for this send only.
 * The typed number is never saved (not in the portal, not in Zoho Books): the server only holds it
 * in memory until the message goes out. Not offered for bulk sends.
 */
export function SendToField({
  partyLabel,
  savedPhone,
  savedOk,
  useOther,
  onUseOther,
  value,
  onChange,
  onBlur,
  error,
}: {
  /** "customer", "vendor", ... */
  partyLabel: string;
  /** The saved number as the browser has it (masked). */
  savedPhone: string | null;
  savedOk: boolean;
  useOther: boolean;
  onUseOther: (v: boolean) => void;
  value: string;
  onChange: (v: string) => void;
  onBlur: () => void;
  error: string | null;
}) {
  const id = useId();
  const typing = useOther || !savedOk;
  const hintId = `${id}-hint`;
  const errId = `${id}-err`;

  const input = (
    <div className="flex flex-col gap-1.5">
      <Input
        id={`${id}-input`}
        type="tel"
        inputMode="tel"
        autoComplete="off"
        spellCheck={false}
        placeholder="e.g. 077 123 4567 or +94 77 123 4567"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        invalid={!!error}
        aria-describedby={error ? `${errId} ${hintId}` : hintId}
        aria-label={savedOk ? "Another WhatsApp number" : undefined}
        className="num"
        autoFocus
      />
      {error && (
        <p id={errId} className="text-[13px] text-bad">
          {error}
        </p>
      )}
      <p id={hintId} className="text-[13px] text-muted">
        For this send only. It isn&apos;t saved in the portal or in Zoho Books.
      </p>
    </div>
  );

  if (!savedOk) {
    return (
      <div className="flex flex-col gap-1.5">
        <label htmlFor={`${id}-input`} className="text-[13px] font-medium text-text-2">
          WhatsApp number for this send
          <span className="text-bad" aria-hidden="true">
            {" "}
            *
          </span>
        </label>
        <p className="text-[13px] text-text-2">
          This {partyLabel} has no usable mobile number in Zoho Books. Type one to send this time.
        </p>
        {input}
      </div>
    );
  }

  const radio = "size-4 shrink-0 accent-[var(--accent)]";
  return (
    <fieldset className="flex flex-col gap-2">
      <legend className="mb-1.5 text-[13px] font-medium text-text-2">Send to</legend>
      <label className="flex items-center gap-2.5 text-sm text-text">
        <input type="radio" name={`${id}-to`} checked={!typing} onChange={() => onUseOther(false)} className={radio} />
        <span>
          Saved number <span className="num text-text-2">{savedPhone}</span>
          <span className="text-muted"> (from Zoho Books)</span>
        </span>
      </label>
      <label className="flex items-center gap-2.5 text-sm text-text">
        <input type="radio" name={`${id}-to`} checked={typing} onChange={() => onUseOther(true)} className={radio} />
        Another number, for this send only
      </label>
      {typing && <div className="pl-[26px]">{input}</div>}
    </fieldset>
  );
}
