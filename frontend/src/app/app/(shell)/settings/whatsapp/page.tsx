import type { Metadata } from "next";
import { Suspense } from "react";
import { WhatsAppSettings } from "@/components/company/settings/WhatsAppSettings";

export const metadata: Metadata = { title: "WhatsApp" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

export default function Page() {
  return (
    <Suspense>
      <WhatsAppSettings />
    </Suspense>
  );
}
