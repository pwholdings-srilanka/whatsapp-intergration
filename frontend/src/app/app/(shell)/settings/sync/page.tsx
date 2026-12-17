import type { Metadata } from "next";
import { Suspense } from "react";
import { SyncSettings } from "@/components/company/settings/SyncSettings";

export const metadata: Metadata = { title: "Sync" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

export default function Page() {
  return (
    <Suspense>
      <SyncSettings />
    </Suspense>
  );
}
