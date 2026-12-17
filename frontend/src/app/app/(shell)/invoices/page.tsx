import type { Metadata } from "next";

export const metadata: Metadata = { title: "Invoices" };

/** Browser-only portal (CompanyShell bails out of server rendering); skip instant-navigation validation. */
export const instant = false;

/** The list is drawn by the invoices layout. */
export default function Page() {
  return null;
}
