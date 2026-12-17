import type { Metadata } from "next";
import { Suspense } from "react";
import { MessageTemplates } from "@/components/company/settings/MessageTemplates";

export const metadata: Metadata = { title: "Message templates" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

export default function Page() {
  return (
    <Suspense>
      <MessageTemplates />
    </Suspense>
  );
}
