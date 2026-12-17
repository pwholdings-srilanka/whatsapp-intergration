"use client";

import { CheckCircle2, MessageCircle, TriangleAlert } from "lucide-react";
import { groupPasscode } from "@/lib/format";
import { APP_NAME } from "@/lib/config";
import { CopyButton } from "@/components/ui/CopyButton";

/** Show-once success screen with Copy and Share on WhatsApp. */
export function PasscodeReveal({
  heading,
  companyName,
  passcode,
  contactPhone,
}: {
  heading: string;
  companyName: string;
  passcode: string;
  contactPhone: string | null;
}) {
  const loginUrl = `${window.location.origin}/login`;
  const message =
    `Hello from ${APP_NAME}. Your login for ${companyName}:\n` +
    `Link: ${loginUrl}\nPasscode: ${passcode}\n` +
    `Please keep this passcode private.`;
  const waPhone = contactPhone?.replace(/\D/g, "");
  const waHref = `https://wa.me/${waPhone ?? ""}?text=${encodeURIComponent(message)}`;

  return (
    <div className="flex flex-col items-center text-center">
      <span className="flex size-12 items-center justify-center rounded-full bg-ok-bg text-ok">
        <CheckCircle2 className="size-6" strokeWidth={1.8} aria-hidden="true" />
      </span>
      <h3 className="mt-3 text-section font-semibold text-ink">{heading}</h3>
      <p className="mt-1 text-sm text-muted">Passcode for {companyName}</p>

      <p
        className="num mt-4 rounded-lg border border-dashed border-border-strong bg-bg px-6 py-3 text-[34px] leading-none font-semibold tracking-[0.18em] text-ink"
        aria-label={`Passcode ${passcode.split("").join(" ")}`}
      >
        {groupPasscode(passcode)}
      </p>

      <div className="mt-4 flex flex-wrap justify-center gap-2">
        <CopyButton value={passcode} label="Copy passcode" />
        <a
          href={waHref}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex h-9 items-center gap-2 rounded border border-border-strong bg-surface px-4 text-sm font-medium text-text hover:bg-bg"
        >
          <MessageCircle className="size-4 text-ok" strokeWidth={1.8} aria-hidden="true" />
          Share on WhatsApp
        </a>
      </div>

      <div role="note" className="mt-5 flex items-start gap-2 rounded border border-warn/25 bg-warn-bg px-3 py-2.5 text-left text-[13px] text-text-2">
        <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warn" strokeWidth={1.8} aria-hidden="true" />
        <span>
          <strong className="font-semibold">This passcode is shown only once.</strong> Copy it now. You can reset it
          later, but you can&apos;t view it again.
        </span>
      </div>
    </div>
  );
}
