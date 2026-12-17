"use client";

import { KeyRound } from "lucide-react";
import { useRouter, useSearchParams } from "next/navigation";
import { use, useEffect, useRef, useState } from "react";
import { browser } from "react-dom";
import { ApiError, api } from "@/lib/api";
import { formatCountdown } from "@/lib/format";
import { chooserHref, forgetOrg } from "@/lib/org";
import { Button } from "@/components/ui/Button";
import { PasscodeInput } from "@/components/ui/PasscodeInput";
import { useLockout } from "./useLockout";

export function CompanyLoginForm() {
  use(browser("Reads the next query param and the session in the browser."));
  const router = useRouter();
  const nextParam = useSearchParams().get("next");
  // Only allow internal app paths as the post-login destination. Signing in always shows the
  // organization chooser first (it goes straight on when the company has one organization).
  const dest = chooserHref(nextParam && /^\/app(\/|$)/.test(nextParam) && nextParam !== "/app" ? nextParam : null);
  const [passcode, setPasscode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const { secondsLeft, lockFor } = useLockout();
  const locked = secondsLeft > 0;
  const inFlight = useRef(false);

  useEffect(() => {
    api("/auth/session?area=company")
      .then(() => router.replace(dest))
      .catch(() => {});
  }, [router, dest]);

  const submit = async (code = passcode) => {
    if (code.length !== 6 || locked || inFlight.current) return;
    inFlight.current = true;
    setLoading(true);
    setError(null);
    try {
      await api("/auth/login", { body: { passcode: code } });
      forgetOrg(); // this tab chooses again after signing in
      router.replace(dest);
    } catch (err) {
      setPasscode("");
      if (err instanceof ApiError && err.status === 429) lockFor(err.retryAfterSeconds || 60);
      else setError(err instanceof ApiError ? err.message : "Something went wrong.");
      setLoading(false);
      inFlight.current = false;
    }
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <span className="flex size-11 items-center justify-center rounded-full bg-accent-soft text-accent">
        <KeyRound className="size-5" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <h1 className="mt-4 text-[22px] font-semibold text-ink">Sign in</h1>
      <p className="mt-1 text-sm text-muted">Enter your company&apos;s 6-digit passcode.</p>

      <div className="mt-6">
        <PasscodeInput
          length={6}
          value={passcode}
          onChange={(v) => {
            setPasscode(v);
            setError(null);
          }}
          onComplete={(v) => void submit(v)}
          label="Company passcode"
          disabled={locked || loading}
          invalid={!!error}
          describedBy="company-passcode-msg"
          autoFocus
        />
      </div>
      <p id="company-passcode-msg" role="status" className="mt-2 min-h-5 text-[13px] text-bad">
        {locked ? `Too many attempts. Try again in ${formatCountdown(secondsLeft)}` : error}
      </p>

      <Button
        type="submit"
        variant="primary"
        size="lg"
        className="mt-3 w-full"
        disabled={passcode.length !== 6 || locked}
        loading={loading}
      >
        Sign in
      </Button>
      <p className="mt-6 text-center text-[13px] text-muted">Don&apos;t have a passcode? Ask your administrator.</p>
    </form>
  );
}
