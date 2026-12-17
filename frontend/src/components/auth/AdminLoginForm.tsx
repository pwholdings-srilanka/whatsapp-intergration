"use client";

import { Eye, EyeOff, Lock } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { use, useEffect, useRef, useState } from "react";
import { browser } from "react-dom";
import { ApiError, api } from "@/lib/api";
import { formatCountdown } from "@/lib/format";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { useLockout } from "./useLockout";

export function AdminLoginForm() {
  use(browser("Reads the reason query param and the session in the browser."));
  const router = useRouter();
  const reason = useSearchParams().get("reason");
  const [passcode, setPasscode] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { secondsLeft, lockFor } = useLockout();
  const locked = secondsLeft > 0;
  const valid = /^\d{8,12}$/.test(passcode);
  const inputRef = useRef<HTMLInputElement>(null);

  // After a wrong passcode (or when a lockout ends), put the caret back in the field.
  useEffect(() => {
    if (!loading && !locked) inputRef.current?.focus();
  }, [loading, locked]);

  // Already signed in? Go straight to the admin area.
  useEffect(() => {
    api("/auth/session?area=admin")
      .then(() => router.replace("/admin/companies"))
      .catch(() => {});
  }, [router]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!valid || locked) return;
    setLoading(true);
    setError(null);
    try {
      await api("/auth/admin/login", { body: { passcode } });
      router.replace("/admin/companies");
    } catch (err) {
      setPasscode("");
      if (err instanceof ApiError && err.status === 429) lockFor(err.retryAfterSeconds || 60);
      else setError(err instanceof ApiError ? err.message : "Something went wrong.");
      setLoading(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <span className="flex size-11 items-center justify-center rounded-full bg-accent-soft text-accent">
        <Lock className="size-5" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <h1 className="mt-4 text-[22px] font-semibold text-ink">Admin sign in</h1>
      <p className="mt-1 text-sm text-muted">Enter the admin passcode (8 to 12 digits).</p>

      {reason === "expired" && !error && !locked && (
        <Alert tone="info" className="mt-5">
          Your session ended. Please sign in again.
        </Alert>
      )}

      <label htmlFor="admin-passcode" className="mt-6 block text-[13px] font-medium text-text-2">
        Admin passcode
      </label>
      <div className="relative mt-1.5">
        <input
          ref={inputRef}
          id="admin-passcode"
          type={show ? "text" : "password"}
          inputMode="numeric"
          autoComplete="current-password"
          autoFocus
          value={passcode}
          disabled={locked}
          onChange={(e) => {
            setPasscode(e.target.value.replace(/\D/g, "").slice(0, 12));
            setError(null);
          }}
          aria-invalid={!!error || undefined}
          aria-describedby="admin-passcode-msg"
          className="num h-12 w-full rounded border border-border-strong bg-surface pr-12 pl-4 text-lg tracking-[0.3em] focus:border-accent focus:ring-2 focus:ring-accent/25 focus:outline-none disabled:bg-bg aria-invalid:border-bad"
        />
        <button
          type="button"
          onClick={() => setShow((s) => !s)}
          aria-label={show ? "Hide passcode" : "Show passcode"}
          title={show ? "Hide passcode" : "Show passcode"}
          className="absolute top-1/2 right-2 flex size-8 -translate-y-1/2 items-center justify-center rounded text-muted hover:bg-divider"
        >
          {show ? <EyeOff className="size-4" strokeWidth={1.8} /> : <Eye className="size-4" strokeWidth={1.8} />}
        </button>
      </div>
      <p id="admin-passcode-msg" role="status" className="mt-2 min-h-5 text-[13px] text-bad">
        {locked ? `Too many attempts. Try again in ${formatCountdown(secondsLeft)}` : error}
      </p>

      <Button type="submit" variant="primary" size="lg" className="mt-3 w-full" disabled={!valid || locked} loading={loading}>
        Sign in
      </Button>
    </form>
  );
}
