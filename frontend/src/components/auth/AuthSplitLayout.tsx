import type { ReactNode } from "react";
import { APP_NAME } from "@/lib/config";
import { BrandMark } from "@/components/ui/BrandMark";
import { PatternBackground } from "@/components/ui/PatternBackground";

/** Light split screen: pattern + product on the left, sign-in card on the right. */
export function AuthSplitLayout({ tagline, children }: { tagline: string; children: ReactNode }) {
  return (
    <div className="grid min-h-screen flex-1 lg:grid-cols-2">
      <div className="relative hidden overflow-hidden bg-[#fafafe] lg:flex lg:flex-col lg:justify-between lg:p-12">
        <PatternBackground opacity={0.12} />
        <div className="relative flex items-center gap-3">
          <BrandMark className="size-10" />
          <span className="text-lg font-semibold text-ink">{APP_NAME}</span>
        </div>
        <div className="relative max-w-md">
          <p className="text-[28px] leading-tight font-semibold text-ink">{tagline}</p>
          <p className="mt-3 text-muted">Invoices from Zoho Books, delivered on WhatsApp, with delivery and read status.</p>
        </div>
        <p className="relative text-[13px] text-muted">Secure passcode sign-in · No passwords to remember</p>
      </div>
      <div className="flex flex-col items-center justify-center bg-surface px-6 py-12">
        <div className="mb-8 flex items-center gap-3 lg:hidden">
          <BrandMark className="size-10" />
          <span className="text-lg font-semibold text-ink">{APP_NAME}</span>
        </div>
        <div className="w-full max-w-sm">{children}</div>
      </div>
    </div>
  );
}
