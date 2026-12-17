"use client";

import { Eye, EyeOff } from "lucide-react";
import { useState, type InputHTMLAttributes } from "react";
import { Input } from "./Field";

/** Password-style input with a show/hide toggle; never autofilled by the browser. */
export function SecretInput({ label, invalid, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string; invalid?: boolean }) {
  const [show, setShow] = useState(false);
  return (
    <div className="relative">
      <Input {...rest} invalid={invalid} type={show ? "text" : "password"} autoComplete="new-password" spellCheck={false} className="pr-10" />
      <button
        type="button"
        onClick={() => setShow((s) => !s)}
        aria-label={show ? `Hide ${label}` : `Show ${label}`}
        title={show ? "Hide" : "Show"}
        className="absolute inset-y-0 right-0 flex w-9 items-center justify-center text-muted hover:text-ink"
      >
        {show ? <EyeOff className="size-4" strokeWidth={1.8} /> : <Eye className="size-4" strokeWidth={1.8} />}
      </button>
    </div>
  );
}
