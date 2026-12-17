import type { Metadata } from "next";
import { Suspense } from "react";
import { ZohoSettings } from "@/components/company/settings/ZohoSettings";

export const metadata: Metadata = { title: "Zoho Books" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

export default function Page() {
  return (
    <Suspense>
      <ZohoSettings />
    </Suspense>
  );
}
